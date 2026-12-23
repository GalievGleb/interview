"""Static module checks for class and pytest screen answers; never run candidate code."""

from __future__ import annotations

import ast
import io
import keyword
import re
import sys
import tokenize
from collections.abc import Callable, Iterator

FunctionNode = ast.FunctionDef | ast.AsyncFunctionDef


def infer_python_dependency_policy(
    task_text: str, *, latest_correction: str = "",
) -> tuple[str, ...] | None:
    """Recognize closed external-package lists in direct source text only."""
    def infer(text: str) -> tuple[str, ...] | None:
        if not isinstance(text, str) or len(text) > 400_000:
            return None
        text = re.sub(r"```[\s\S]*?```", "", text)
        # Quoted instructions and example prose are evidence, not instructions.
        for opening, closing in [('"', '"'), ("'", "'"), ("«", "»"), ("“", "”"), ("‘", "’"), ("`", "`")]:
            # A word apostrophe (including a plural possessive) cannot open
            # a quotation. Inside quotes, contractions cannot close it.
            pattern = (r"(?<!\w)'(?:[^']|'(?=\w))*'(?!\w)" if opening == "'" else
                       r"‘(?:[^’]|’(?=\w))*’(?!\w)" if opening == "‘" else
                       re.escape(opening) + "[^" + re.escape(opening + closing) + "]*"
                       + re.escape(closing))
            text = re.sub(
                pattern,
                lambda match: "" if re.search(
                    r"dependencies|зависимост|standard library|стандартную библиотеку",
                    match[0], re.IGNORECASE
                ) else match[0],
                text,
            )
        # A labelled example owns its indented continuation, including blanks.
        text = re.sub(
            r"(?im)^[ \t]*(?:example|пример|цитата)[ \t]*:[^\n]*"
            r"(?:\n(?:[ \t]+[^\n]*|[ \t]*(?=\n|$)))*",
            "", text,
        )
        if re.search(r"(?:use only (?:the )?standard library|"
                     r"использовать только стандартную библиотеку|"
                     r"no external dependencies\s*[.;\n]|"
                     r"без внешних зависимостей\s*[.;\n])", text, re.IGNORECASE):
            return ()
        pattern = (
            r"(?:(?:no|do not add) external dependencies\s+(?:except|other than)|"
            r"only external dependencies\s*:|"
            r"(?:без\s+)?внешни[хе]\s+зависимост(?:ей|и)\s*,?\s*кроме)"
            r"\s*([^.;\n]+)"
        )
        policy: tuple[str, ...] | None = None
        for match in re.finditer(pattern, text, re.IGNORECASE):
            items = re.split(r"\s*(?:,|/|\band\b|\bи\b)\s*", match[1], flags=re.IGNORECASE)
            roots = tuple(item.strip().strip("'\"`‘’“”«»").lower() for item in items)
            if (len(roots) > 64 or sum(map(len, roots)) > 4096 or
                    any(not re.fullmatch(r"[a-z_][a-z0-9_]*", root)
                        or keyword.iskeyword(root) for root in roots)):
                continue
            policy = tuple(dict.fromkeys(roots))
        return policy

    correction = infer(latest_correction)
    return correction if correction is not None else infer(task_text)


def has_disallowed_dependency_import(
    tree: ast.Module, allowed_dependencies: tuple[str, ...],
) -> bool:
    """Compare static import roots with stdlib and a source-owned closed list."""
    allowed = sys.stdlib_module_names | frozenset(allowed_dependencies)
    return any(
        (isinstance(node, ast.Import) and any(
            alias.name.split(".")[0] not in allowed for alias in node.names
        )) or (isinstance(node, ast.ImportFrom) and (
            node.level != 0 or node.module is None or node.module.split(".")[0] not in allowed
        ))
        for node in ast.walk(tree)
    )


def has_invalid_pydantic_constructor_kwargs(tree: ast.Module) -> bool:
    """Prove duplicate kwargs for direct imported BaseModel subclasses only.

    No mapping evaluation or general data flow: literal dict keys and finite
    local loop names suffice. Any scope conflict masks identity/key evidence.
    """
    scopes = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
    comprehensions = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
    postponed_annotations = any(
        isinstance(node, ast.ImportFrom) and node.module == "__future__"
        and any(item.name == "annotations" for item in node.names) for node in tree.body
    )
    if sum(1 for _ in ast.walk(tree)) > 20_000:
        return False

    def definition_expressions(node: ast.AST) -> list[ast.expr]:
        """Expressions evaluated in the namespace containing a definition."""
        if isinstance(node, ast.ClassDef):
            return [*node.bases, *node.decorator_list, *(item.value for item in node.keywords)]
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            return []
        expressions = [*node.args.defaults, *(value for value in node.args.kw_defaults if value is not None)]
        if not isinstance(node, ast.Lambda):
            expressions.extend(node.decorator_list)
            if not postponed_annotations:
                if node.returns is not None:
                    expressions.append(node.returns)
                for argument in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs,
                                 *([node.args.vararg] if node.args.vararg else []),
                                 *([node.args.kwarg] if node.args.kwarg else [])]:
                    if argument.annotation is not None:
                        expressions.append(argument.annotation)
        return expressions

    def flat(body: list[ast.stmt], *, function_scope: bool = False) -> list[ast.AST]:
        nodes: list[ast.AST] = []
        pending: list[ast.AST] = list(body)
        while pending:
            node = pending.pop()
            nodes.append(node)
            if isinstance(node, comprehensions):
                # Comprehension targets belong to its implicit function scope;
                # walrus targets in its expressions still bind outside it.
                pending.extend([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt])
                for generator in node.generators:
                    pending.extend([generator.iter, *generator.ifs])
            elif isinstance(node, scopes):
                # Include immediate binding expressions such as a default
                # walrus; deferred bodies have their own binding scan.
                pending.extend(definition_expressions(node))
            elif isinstance(node, ast.AnnAssign):
                pending.append(node.target)
                if node.value is not None:
                    pending.append(node.value)
                if not postponed_annotations and not function_scope:
                    pending.append(node.annotation)
            else:
                pending.extend(ast.iter_child_nodes(node))
        return nodes

    def bindings(nodes: list[ast.AST]) -> set[str]:
        """Conservatively recognize syntax that can replace a proven name."""
        names: set[str] = set()
        for node in nodes:
            if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                names.add(node.id)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                names.add(node.name)
            elif isinstance(node, (ast.ExceptHandler, ast.MatchAs, ast.MatchStar)) and node.name:
                names.add(node.name)
            elif isinstance(node, ast.MatchMapping) and node.rest:
                names.add(node.rest)
            elif isinstance(node, (ast.Global, ast.Nonlocal)):
                names.update(node.names)
            elif isinstance(node, ast.Import):
                names.update(item.asname or item.name.split(".")[0] for item in node.names)
            elif isinstance(node, ast.ImportFrom):
                names.update(item.asname or item.name for item in node.names)
        return names

    def visit_scope(body: list[ast.stmt], inherited: dict[str, str],
                    inherited_models: set[str], arguments: set[str],
                    inherited_bindings: set[str], *, initial_keys: dict[str, frozenset[str]] | None = None,
                    expected: bool = False,
                    closure: tuple[dict[str, str], set[str], set[str]] | None = None,
                    function_scope: bool = False) -> bool:
        nodes = flat(body, function_scope=function_scope)
        aliases = {**inherited, **_import_aliases(tuple(nodes))}
        stores = arguments | {
            node.id for node in nodes if isinstance(node, ast.Name)
            and isinstance(node.ctx, (ast.Store, ast.Del))
        } | {
            node.name for node in nodes
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        } | {
            node.name for node in nodes if isinstance(node, ast.ExceptHandler) and node.name
        }
        imported: dict[str, str] = {}
        context_bindings = inherited_bindings | arguments | bindings(nodes)
        # Match captures and scope declarations are bindings without Name(Store).
        stores.update(bindings([node for node in nodes if isinstance(
            node, (ast.MatchAs, ast.MatchStar, ast.MatchMapping, ast.Global, ast.Nonlocal)
        )]))
        for node in nodes:
            if isinstance(node, ast.ImportFrom) and node.level:
                stores.update(item.asname or item.name for item in node.names)
                continue
            for name, canonical in _import_aliases((node,)).items():
                if name in imported and imported[name] != canonical:
                    stores.add(name)
                imported[name] = canonical
        for node in nodes:
            if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
                attribute_name = _dotted_name(node)
                if attribute_name and _resolve_alias(attribute_name, aliases) in {
                    "pydantic.BaseModel", "pytest.raises", "builtins.TypeError",
                }:
                    stores.add(attribute_name.split(".")[0])
        for name in stores:
            aliases.pop(name, None)
        models = inherited_models - stores - set(imported)
        for node in nodes:
            if not isinstance(node, ast.ClassDef):
                continue
            if any(
                (base_name := _dotted_name(base)) is not None
                and _resolve_alias(base_name, aliases) == "pydantic.BaseModel"
                and base_name.split(".")[0] in aliases for base in node.bases
            ):
                conflicts = arguments | {
                    item.id for item in nodes if isinstance(item, ast.Name)
                    and isinstance(item.ctx, (ast.Store, ast.Del))
                } | {
                    item.name for item in nodes
                    if isinstance(item, scopes) and item is not node and hasattr(item, "name")
                } | set(_import_aliases(tuple(nodes)))
                if node.name not in conflicts:
                    models.add(node.name)

        scope_environment = (aliases, models, context_bindings)

        def key_options(key: ast.expr | None, keys: dict[str, frozenset[str]]) -> frozenset[str]:
            if isinstance(key, ast.Constant) and isinstance(key.value, str):
                return frozenset((key.value,))
            if isinstance(key, ast.Name):
                return keys.get(key.id, frozenset())
            return frozenset()

        def call_invalid(call: ast.Call, keys: dict[str, frozenset[str]], model_names: set[str]) -> bool:
            if not isinstance(call.func, ast.Name) or call.func.id not in model_names:
                return False
            groups: list[list[frozenset[str]]] = []
            explicit = [frozenset((kw.arg,)) for kw in call.keywords if kw.arg is not None]
            groups.append(explicit)
            groups.extend([
                key_options(key, keys) for key in kw.value.keys
            ] for kw in call.keywords if kw.arg is None and isinstance(kw.value, ast.Dict))
            for index, group in enumerate(groups):
                # Duplicate keys within one dict replace; only call groups collide.
                for other in groups[index + 1:]:
                    guaranteed = set().union(*(option for option in other if len(option) == 1))
                    if any(option and option <= guaranteed for option in group):
                        return True
                    guaranteed = set().union(*(option for option in group if len(option) == 1))
                    if any(option and option <= guaranteed for option in other):
                        return True
            return False

        def expects_typeerror(expression: ast.expr | None, scope_aliases: dict[str, str],
                              scope_bindings: set[str]) -> bool:
            if isinstance(expression, ast.Tuple):
                return any(expects_typeerror(item, scope_aliases, scope_bindings) for item in expression.elts)
            name = _dotted_name(expression) if expression is not None else None
            return bool(name and (
                (name == "TypeError" and name not in scope_bindings and "*" not in scope_bindings)
                or (name.split(".")[0] in scope_aliases
                    and _resolve_alias(name, scope_aliases) == "builtins.TypeError")
            ))

        def pytest_context(expression: ast.expr, scope_aliases: dict[str, str],
                           scope_bindings: set[str]) -> bool:
            if not isinstance(expression, ast.Call) or len(expression.args) != 1:
                return False
            if any(item.arg not in {"match", "check"} for item in expression.keywords):
                return False
            name = _dotted_name(expression.func)
            return bool(name and name.split(".")[0] in scope_aliases
                        and "*" not in scope_bindings
                        and _resolve_alias(name, scope_aliases) == "pytest.raises"
                        and expects_typeerror(expression.args[0], scope_aliases, scope_bindings))

        def loop_keys(target: ast.expr, iterable: ast.expr, keys: dict[str, frozenset[str]],
                      rebound: set[str]) -> dict[str, frozenset[str]]:
            local = dict(keys)
            for child in ast.walk(target):
                if isinstance(child, ast.Name):
                    local.pop(child.id, None)
            values = iterable.elts if isinstance(iterable, (ast.Tuple, ast.List)) else []
            targets = target.elts if isinstance(target, (ast.Tuple, ast.List)) else [target]
            for index, item_target in enumerate(targets):
                if not isinstance(item_target, ast.Name) or not values or len(values) > 64:
                    continue
                options: set[str] = set()
                for value in values:
                    item = value
                    if isinstance(target, (ast.Tuple, ast.List)):
                        if not isinstance(value, (ast.Tuple, ast.List)) or len(value.elts) != len(targets):
                            break
                        item = value.elts[index]
                    if not isinstance(item, ast.Constant) or not isinstance(item.value, str):
                        break
                    options.add(item.value)
                else:
                    if item_target.id not in rebound and "*" not in rebound:
                        local[item_target.id] = frozenset(options)
            return local

        def walk(node: ast.AST, keys: dict[str, frozenset[str]], expected: bool = False,
                 environment: tuple[dict[str, str], set[str], set[str]] | None = None) -> bool:
            current = environment if environment is not None else scope_environment
            scope_aliases, scope_models, scope_bindings = current
            if isinstance(node, ast.Call) and not expected and call_invalid(node, keys, scope_models):
                return True
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                # Defaults/decorators execute now; the body executes later and
                # cannot inherit a caller's TypeError handler or finite loop keys.
                outer = definition_expressions(node)
                if any(walk(value, keys, expected, current) for value in outer):
                    return True
                enclosing = closure if closure is not None and current is scope_environment else current
                body = [ast.Expr(value=node.body)] if isinstance(node, ast.Lambda) else node.body
                return visit_scope(body, *enclosing[:2], _argument_bindings(node.args), enclosing[2],
                                   function_scope=True)
            if isinstance(node, ast.ClassDef):
                outer = definition_expressions(node)
                if any(walk(value, keys, expected, current) for value in outer):
                    return True
                # Class namespaces serve immediate expressions, but do not form
                # lexical closures for methods, nested classes or comprehensions.
                enclosing = closure if closure is not None and current is scope_environment else current
                return visit_scope(node.body, *enclosing[:2], set(), enclosing[2],
                                   initial_keys=keys, expected=expected, closure=enclosing)
            if isinstance(node, comprehensions):
                local_aliases, local_models, local_bindings = (
                    closure if closure is not None and current is scope_environment else current
                )
                local_aliases, local_models, local_bindings = (
                    dict(local_aliases), set(local_models), set(local_bindings)
                )
                deferred = isinstance(node, ast.GeneratorExp)
                # Outer loop facts describe creation time, not later generator
                # consumption. Its own finite targets can establish fresh facts.
                local_keys = {} if deferred else dict(keys)
                protected = False if deferred else expected
                bound = {
                    child.id for generator in node.generators for child in ast.walk(generator.target)
                    if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Store)
                }
                # Every target is local to the entire implicit function scope,
                # including loads before that target's own iterable/assignment.
                for name in bound:
                    local_aliases.pop(name, None)
                    local_models.discard(name)
                    local_keys.pop(name, None)
                local_bindings.update(bound)
                expressions = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
                expressions.extend(condition for generator in node.generators for condition in generator.ifs)
                expressions.extend(generator.iter for generator in node.generators)
                rebound = bindings(flat([ast.Expr(value=value) for value in expressions]))
                for index, generator in enumerate(node.generators):
                    local = (local_aliases, local_models, local_bindings)
                    if walk(generator.iter, keys if index == 0 else local_keys,
                            expected if index == 0 else protected, current if index == 0 else local):
                        return True
                    local_keys = loop_keys(generator.target, generator.iter, local_keys, rebound)
                    if walk(generator.target, local_keys, protected, local) or any(
                        walk(condition, local_keys, protected, local) for condition in generator.ifs
                    ):
                        return True
                local = (local_aliases, local_models, local_bindings)
                values = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
                return any(walk(value, local_keys, protected, local) for value in values)
            if isinstance(node, (ast.With, ast.AsyncWith)):
                # Context expressions run before their own handler is entered.
                protected = expected
                for context_item in node.items:
                    if walk(context_item.context_expr, keys, protected, current):
                        return True
                    protected = protected or pytest_context(context_item.context_expr, scope_aliases, scope_bindings)
                    if context_item.optional_vars is not None and walk(
                        context_item.optional_vars, keys, protected, current
                    ):
                        return True
                return any(walk(child, keys, protected, current) for child in node.body)
            if isinstance(node, (ast.Try, ast.TryStar)):
                # Keep the exemption local to the guarded body. A re-raise is
                # not a handled demonstration; deferred functions reset it.
                # Only the first handler is proven: an earlier broad/dynamic
                # handler could intercept and re-raise before a later match.
                handled = isinstance(node, ast.Try) and any(expects_typeerror(
                    handler.type, scope_aliases, scope_bindings
                ) and not any(
                    isinstance(child, ast.Raise) for child in flat(handler.body, function_scope=function_scope)
                ) for handler in node.handlers[:1])
                return any(walk(child, keys, expected or handled, current) for child in node.body) or any(
                    walk(child, keys, expected, current)
                    for child in [*node.handlers, *node.orelse, *node.finalbody]
                )
            if isinstance(node, (ast.For, ast.AsyncFor)):
                if walk(node.iter, keys, expected, current) or walk(node.target, keys, expected, current):
                    return True
                rebound = bindings([n for statement in node.body for n in ast.walk(statement)])
                local = loop_keys(node.target, node.iter, keys, rebound)
                return any(walk(child, local, expected, current) for child in node.body) or any(
                    walk(child, keys, expected, current) for child in node.orelse
                )
            if isinstance(node, ast.AnnAssign):
                children = [node.target, *([node.value] if node.value is not None else [])]
                if not postponed_annotations and not function_scope:
                    children.append(node.annotation)
                return any(walk(child, keys, expected, current) for child in children)
            return any(walk(child, keys, expected, current) for child in ast.iter_child_nodes(node))

        return any(walk(node, initial_keys or {}, expected) for node in body)

    return visit_scope(tree.body, {}, set(), set(), set())

_FILESYSTEM_CALLS = {
    "open",
    "read_text",
    "read_bytes",
    "write_text",
    "write_bytes",
    "unlink",
    "rmdir",
    "mkdir",
    "rename",
    "touch",
    "rmtree",
    "move",
    "copy2",
}
_SCOPED_FILESYSTEM_CALLS = {
    "replace",
    "copy",
    "remove",
    "listdir",
    "scandir",
    "walk",
    "stat",
    "lstat",
    "readlink",
    "symlink",
    "link",
    "chdir",
    "getcwd",
    "makedirs",
    "removedirs",
    "copyfile",
    "copytree",
    "NamedTemporaryFile",
    "TemporaryFile",
    "TemporaryDirectory",
    "mkdtemp",
    "mkstemp",
}
_PROCESS_CALLS = {"system", "popen", "Popen", "spawn", "fork", "execv", "execve", "exit"}
_PROCESS_MODULES = {"subprocess", "multiprocessing", "pty"}
_BUILTIN_OPERATIONS = {"__import__", "compile", "eval", "exec", "open"}
_PROCESS_OPERATIONS = _PROCESS_CALLS | {
    "run",
    "call",
    "check_call",
    "check_output",
    "Process",
    "Pool",
    "get_context",
    "start",
    "terminate",
    "kill",
}
_FRAMEWORK_NAMES = {
    "pytest",
    "pydantic",
    "BaseModel",
    "Field",
    "field_validator",
    "model_validator",
    "validator",
    "root_validator",
    "ConfigDict",
    "ValidationError",
}


def _quoted_value_occurrences(text: str, value: str) -> list[tuple[int, int]]:
    return [
        match.span()
        for opening, closing in [("'", "'"), ('"', '"'), ("«", "»"), ("“", "”"), ("‘", "’")]
        for match in re.finditer(re.escape(opening + value + closing), text)
    ]


def _quote_names_identifier(before: str, after: str) -> bool:
    """Recognize explicit names in definitions/imports/calls, including lists."""
    quoted_identifier = r"""["'«“‘`][A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*["'»”’`]"""
    if re.search(
        r"(?:\bclass|\bmodel|модел\w*|класс\w*)\s+"
        r"(?:(?:named|called|name|с\s+именем|по\s+имени|имени|с\s+названием)\s+)?$",
        before,
        re.IGNORECASE,
    ):
        return True
    if re.search(r"\b(?:from|из)\s+$", before, re.IGNORECASE) and (
        re.match(r"\s*(?:import|импорт\w*)\b", after, re.IGNORECASE)
        or re.search(
            rf"(?:\bimport|импорт\w*)\s+{quoted_identifier}"
            rf"(?:\s*(?:,|and|и)\s*{quoted_identifier})*\s+(?:from|из)\s*$",
            before,
            re.IGNORECASE,
        )
    ):
        return True
    naming = list(
        re.finditer(
            r"(?:\bfields?|\battributes?|поле|поля|полями|полей|атрибут\w*|"
            r"\bimport|импорт\w*|\bdecorators?|декоратор\w*|\b(?:function\s+)?calls?|"
            r"\bfunctions?|функци\w*|\bmethods?|метод\w*|вызов\w*|\bmodules?|модул\w*)\s+"
            r"(?:(?:named|called|с\s+именами|с\s+именем)\s+)?",
            before,
            re.IGNORECASE,
        )
    )
    if not naming:
        return False
    return bool(
        re.fullmatch(
            rf"\s*(?:{quoted_identifier}\s*(?:(?:,|and|и)\s*)?)*",
            before[naming[-1].end() :],
            re.IGNORECASE,
        )
    )


def _has_reserved_keyword_value(task_text: str, value: str) -> bool:
    # A quote anywhere in the statement must not turn an independent keyword
    # default into a same-name string. Inspect explicit bare value contexts.
    bare_text = task_text
    for opening, closing in [("'", "'"), ('"', '"'), ("«", "»"), ("“", "”"), ("‘", "’")]:
        bare_text = re.sub(
            re.escape(opening) + "[^" + re.escape(closing) + "\\n]*" + re.escape(closing),
            " ",
            bare_text,
        )
    bare_text = bare_text.replace("`", "")
    return bool(
        re.search(
            r"(?:\bdefault(?:\s+value)?(?:\s+(?:to|of|is))?|\bliteral|\bvalue|="
            r"|\breturn(?:s|ed)?|\byield(?:s|ed)?|\bis|\bequals?|\bresult|\bexpect(?:ed)?"
            r"|по\s+умолчанию|значени\w*|литерал\w*|must\s+be|долж\w*\s+быть"
            r"|возвращ\w*|выда\w*|результат\w*|равен|равно|ожида\w*)"
            r"\s*:?\s*" + re.escape(value) + r"\b",
            bare_text,
            re.IGNORECASE,
        )
    )


def normalize_profile_literal(value: str) -> str:
    """Canonicalize explicit string/bytes tokens, retaining numeric identity."""
    if (
        len(value) >= 2 and value[0] in {"'", '"'} and value[-1] == value[0]
    ) or re.match(r"(?i)^b(['\"])", value):
        try:
            parsed = ast.literal_eval(value)
        except (SyntaxError, ValueError, MemoryError, RecursionError):
            return value
        if isinstance(parsed, (str, bytes)):
            return repr(parsed)
    if value in {"None", "True", "False"} or re.fullmatch(
        r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?", value
    ):
        return value
    # Legacy profile observations carry string values without repr quotes.
    return repr(value)


def _displayed_example_literals(value: str, task_text: str) -> list[str] | None:
    """Expand bounded displayed calls, comparisons, scalar bindings/arguments."""
    if len(value) > 512:
        return None
    tree: ast.AST
    try:
        expression = ast.parse(value, mode="eval")
    except (SyntaxError, ValueError, MemoryError, RecursionError):
        try:
            module = ast.parse(value, mode="exec")
        except (SyntaxError, ValueError, MemoryError, RecursionError):
            return None
        if len(module.body) != 1 or not isinstance(module.body[0], ast.Assign):
            return None
        assignment = module.body[0]
        if len(assignment.targets) != 1 or not isinstance(assignment.targets[0], ast.Name):
            return None
        rhs = assignment.value
        scalar = isinstance(rhs, ast.Constant) and isinstance(
            rhs.value, (str, bytes, int, float, bool, type(None))
        )
        signed = (
            isinstance(rhs, ast.UnaryOp)
            and isinstance(rhs.op, (ast.UAdd, ast.USub))
            and isinstance(rhs.operand, ast.Constant)
            and type(rhs.operand.value) in (int, float)
        )
        if not (scalar or signed):
            return None
        tree = module
    else:
        if isinstance(expression.body, ast.Tuple):
            if len(expression.body.elts) < 2 or not all(
                (
                    isinstance(item, ast.Constant)
                    and isinstance(item.value, (str, bytes, int, float, bool, type(None)))
                ) or (
                    isinstance(item, ast.UnaryOp)
                    and isinstance(item.op, (ast.UAdd, ast.USub))
                    and isinstance(item.operand, ast.Constant)
                    and type(item.operand.value) in (int, float)
                )
                for item in expression.body.elts
            ):
                return None
        elif not isinstance(expression.body, (ast.Call, ast.Compare)):
            return None
        tree = expression
    if len(tuple(ast.walk(tree))) > 64:
        return None
    # Keep string-token whitespace intact while allowing syntax spacing.
    tokens = [
        token
        for token in tokenize.generate_tokens(io.StringIO(value).readline)
        if token.type not in {
            tokenize.NEWLINE, tokenize.NL, tokenize.ENDMARKER,
            tokenize.INDENT, tokenize.DEDENT, tokenize.COMMENT,
        }
    ]
    patterns = []
    for token in tokens:
        text = token.string
        pattern = re.escape(text)
        # Plain string arguments may use either quote spelling. Escaped and
        # quote-bearing strings retain exact spelling for conservative matching.
        if token.type == tokenize.STRING and re.fullmatch(r"(['\"])[^'\"\\\n]*\1", text):
            content = re.escape(text[1:-1])
            pattern = "(?:'" + content + "'|\"" + content + '\")'
        patterns.append(pattern)
    syntax_pattern = r"\s*".join(patterns)
    # A sentence-final period is allowed, but decimal/exponent continuation
    # belongs to the displayed NUMBER token rather than the required integer.
    pattern = r"(?<![\w.])" + syntax_pattern + r"(?!\w|\.(?:\d|[eE][+-]?\d))"
    matches = list(re.finditer(pattern, task_text))
    protected = {match.start(): match.end() for match in matches}
    quoted: list[tuple[int, int]] = []
    pairs = {"'": "'", '"': '"', "«": "»", "“": "”", "‘": "’"}
    closing: str | None = None
    start = 0
    index = 0
    while index < len(task_text):
        # Treat matched syntax atomically: its argument quotes belong to the
        # expression, not to the surrounding prose/string's quote pairing.
        if index in protected:
            index = protected[index]
            continue
        character = task_text[index]
        if character == "\\":
            index += 2
            continue
        if closing is not None:
            if task_text.startswith(closing, index):
                quoted.append((start, index))
                index += len(closing)
                closing = None
                continue
        elif character in pairs:
            # Apostrophes inside natural words are not opening quotes. Python
            # string prefixes such as r'...' and br'...' remain quoted data.
            word = re.search(r"[A-Za-z]+$", task_text[:index])
            prefix = word.group().lower() if word else ""
            contraction = (
                character == "'" and index > 0 and index + 1 < len(task_text)
                and task_text[index - 1].isalnum() and task_text[index + 1].isalnum()
                and prefix not in {"r", "u", "b", "f", "br", "rb", "fr", "rf"}
            )
            if not contraction:
                closing = (
                    character * 3
                    if character in {"'", '"'} and task_text.startswith(character * 3, index)
                    else pairs[character]
                )
                index += len(closing)
                start = index
                continue
        index += 1
    # A real whole quoted value takes precedence over another code occurrence.
    # Use paired content spans, not arbitrary quotes on either side of code.
    if any(task_text[start:end] == value for start, end in quoted):
        return None
    if not any(
        not any(start <= match.start() and match.end() <= end for start, end in quoted)
        for match in matches
    ):
        return None
    return sorted(profile_literals(tuple(profile_nodes(tree))))


_PYTEST_SUBJECT_SOURCE_CHARS = 400_000
_PYTEST_SUBJECT_ITEMS = 64
_PYTEST_SUBJECT_CHARS = 4_096
_SOURCE_IDENTIFIER = r"[A-Za-z_]\w*"
_SOURCE_DOTTED_IDENTIFIER = rf"{_SOURCE_IDENTIFIER}(?:\.{_SOURCE_IDENTIFIER})*"


def requires_python_module_delivery(task_text: str, *, tests_only: bool = False) -> bool:
    """Preserve module admission while sharing qualified artifact selection."""
    kind = _requested_python_delivery(task_text)
    return kind == "tests" if tests_only else kind in {"tests", "class", "module"}


def requires_python_function_delivery(task_text: str) -> bool:
    """Recognize an explicit function request before any reference-purpose tail."""
    return _requested_python_delivery(task_text) == "function"


def _requested_python_delivery(task_text: str) -> str | None:
    """Admit explicit delivered-code commands from bounded task-owned prose only.

    This recognizes clear requests, not profiles or a guessed solution. Unknown
    phrasing fails closed; quoted/code examples cannot supply an instruction.
    Every artifact preserves the same whole-request qualifications and withdrawals.
    """
    if not isinstance(task_text, str) or len(task_text) > _PYTEST_SUBJECT_SOURCE_CHARS:
        return None
    # Some observations transcribe line breaks as literal backslash-n tokens.
    text = task_text.replace("\\n", "\n")
    text = re.sub(r"\bdon['’]t\b", "do not", text, flags=re.IGNORECASE)
    text = re.sub(r"```[\s\S]*?(?:```|$)", " ", text)
    # A word apostrophe cannot open a quote. Inside a quote, an apostrophe
    # followed by a word character cannot close it (for example, user's).
    text = re.sub(
        r'''(?s)""".*?(?:"""|$)|\x27\x27\x27.*?(?:\x27\x27\x27|$)|'''
        r'''"(?:\\.|[^"\\])*(?:"|$)|'''
        r"(?<!\w)\x27(?:\\.|[^\x27\\]|\x27(?=\w))*(?:\x27|$)|"
        r"`[^`]*(?:`|$)|«[^»]*(?:»|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)",
        " ", text,
    )
    if re.search(
        r"\b(?:no\s+code|without\s+code|only\s+(?:analysis|theory)|"
        r"без\s+кода|только\s+(?:анализ|теори\w*)|"
        r"(?:not|never|не|нельзя)\s+(?:(?:need\s+to|нужно|надо)\s+)?"
        r"(?:write|provide|deliver|return|писать|написать|давать|дать|вернуть)"
        r"\s+(?:any\s+|никак\w*\s+)?(?:code|код\w*))\b", text, re.IGNORECASE,
    ):
        return None
    # Qualifications and later prohibitions own the complete request, even
    # when an earlier clause begins with a delivery verb. Explanation alongside
    # delivered code remains affirmative; explanation-only/discussion does not.
    if re.search(
        r"\b(?:in\s+theory|for\s+discussion|as\s+(?:an?\s+)?example\s+only|"
        r"only\s+(?:explain|discuss)|"
        r"только\s+(?:объясн\w*|объясни|обсужд\w*)|"
        r"в\s+теори\w*|для\s+обсуждени\w*)\b",
        text, re.IGNORECASE,
    ):
        return None
    nouns = (
        r"them|it|code|tests?|class|model|module|functions?|их|его|её|это|код\w*|"
        r"тест\w*|класс\w*|модел\w*|модул\w*|функци\w*"
    )
    withdrawals = list(re.finditer(
        r"\b(?:not|never|without|не|нельзя|без)\s+"
        r"(?:implement\w*|complete|write|deliver|provide|create|return|"
        r"реализ\w*|писать|написать|создавать|создать|давать|дать|вернуть)\s+"
        r"(?:(?:the|any|a|an)\s+)?"
        rf"(?P<target>{nouns})\b",
        text, re.IGNORECASE,
    ))
    withdrawals.extend(re.finditer(
        rf"\b(?P<target>{nouns})\s+(?:(?:is|are)\s+)?not\s+(?:required|needed)\b",
        text, re.IGNORECASE,
    ))

    def deliverable_kind(noun: str) -> str:
        if re.fullmatch(r"tests?|test\s+file|тест\w*", noun, re.IGNORECASE):
            return "tests"
        if re.fullmatch(r"class|model|класс\w*|модел\w*", noun, re.IGNORECASE):
            return "class"
        if re.fullmatch(r"functions?|функци\w*", noun, re.IGNORECASE) or re.fullmatch(
            rf"{_SOURCE_DOTTED_IDENTIFIER}\s*\([^();\n!?]{{0,100}}\)|"
            r"[A-Za-z_]\w*_\w+", noun,
        ):
            return "function"
        return "module"
    command = re.compile(
        r"^\s*(?:[-*\d.)]+\s*)?(?:(?:please|пожалуйста)\s*,?\s*)?"
        r"(?:(?:нужно|необходимо)\s+)?"
        r"(?:write|implement|complete|create|return|provide|deliver|"
        r"написать|напиши|напишите|писать|создать|создай|создайте|"
        r"реализовать|реализуй|реализуйте|дать|дай|дайте|вернуть|верни|верните|"
        r"предоставить|предоставь|предоставьте)\b"
        r"[^;.!?\n]{0,120}?\b"
        r"(?P<deliverable>class|model|tests?|test\s+file|module|code|functions?|"
        r"класс\w*|модел\w*|тест\w*|модул\w*|код\w*|функци\w*|"
        rf"{_SOURCE_DOTTED_IDENTIFIER}\s*\([^();\n!?]{{0,100}}\)|"
        r"[A-Za-z_]\w*_\w+)(?!\w)",
        re.IGNORECASE | re.MULTILINE,
    )
    # Keep dotted identifiers/decimal tokens inside their original clause so
    # wrapped conjunctions retain the preceding negation.
    for clause in re.split(r"[;!]|(?<!\w)\.|\.(?!\w)", text):
        if "?" in clause:
            continue
        if re.search(
            r"\b(?:return|provide|deliver|вернуть|верни|верните|дать|дай|дайте|"
            r"предоставить|предоставь|предоставьте)\b", clause,
            re.IGNORECASE,
        ) and re.search(
            r"\b(?:results?|output|execution|результат\w*|вывод\w*|выполнени\w*)\b",
            clause, re.IGNORECASE,
        ):
            continue
        match = command.search(clause)
        if match is None:
            continue
        kind = deliverable_kind(match["deliverable"])
        deliverable_end = match.end()
        # The code noun can name the container for explicitly requested tests.
        # Keep that purpose adjacent to the noun, not a test mention elsewhere.
        if re.fullmatch(r"code|module", match["deliverable"], re.IGNORECASE):
            test_purpose = re.match(
                r"\s+(?:for|containing)\s+(?:pytest\s+)?tests?\b",
                clause[deliverable_end:], re.IGNORECASE,
            )
            if test_purpose is not None:
                kind = "tests"
                deliverable_end += test_purpose.end()
        if (
            # A subject modifier is a name/call, not arbitrary trailing prose.
            # Allow argument commas, but never consume a new subordinate subject.
            re.match(r"\s+(?:(?:for|для)\s+"
                     r"(?=[^;\n!?]{1,120}\s+(?:(?:is|are)\s+)?(?:not|не)\b)"
                     r"(?:(?:existing|существующ\w*|function|функци\w*)\s+){0,2}"
                     rf"{_SOURCE_DOTTED_IDENTIFIER}(?:\([^();\n!?]{{0,100}}\))?\s+)?"
                     r"(?:(?:is|are)\s+)?(?:not\s+(?:required|needed)|"
                     r"не\s+(?:нужно|требуется))\b",
                     clause[deliverable_end:], re.IGNORECASE)
            or any(
                deliverable_kind(item["target"]) == "module"
                or deliverable_kind(item["target"]) == kind
                for item in withdrawals
            )
        ):
            continue
        if kind == "function":
            subject_text = (
                clause[deliverable_end:].lstrip()
                if re.fullmatch(r"functions?|функци\w*", match["deliverable"], re.I)
                else match["deliverable"]
            )
            subject = re.match(
                rf"(?P<name>{_SOURCE_DOTTED_IDENTIFIER})(?:\([^();\n!?]{{0,100}}\))?",
                subject_text,
            )
            suffix = (
                subject_text[subject.end():] if subject is not None
                and re.fullmatch(r"functions?|функци\w*", match["deliverable"], re.I)
                else clause[deliverable_end:]
            )
            if re.match(
                r"(?:\s+(?:using|based\s+on|используя|по)\s+[^;\n!?]{1,100}?)?"
                r"\s+(?:(?:is|are)\s+)?(?:not\s+(?:required|needed)|"
                r"не\s+(?:нужно|требуется))\b", suffix, re.IGNORECASE,
            ):
                continue
            if subject is not None and any(
                item["subject"] in {subject["name"], subject["name"].rsplit(".", 1)[-1]}
                for item in re.finditer(
                    r"\b(?:not|never|without|не|нельзя|без)\s+"
                    r"(?:implement\w*|complete|write|deliver|provide|create|return|реализ\w*|"
                    r"писать|написать|создавать|создать|давать|дать|вернуть)\s+"
                    rf"(?P<subject>{_SOURCE_DOTTED_IDENTIFIER})\b",
                    text, re.IGNORECASE,
                )
            ):
                # A same-subject withdrawal owns the whole function request.
                continue
        if not re.search(
            # Prose artifact heads before the code noun make it a subject,
            # not the requested deliverable. Code followed by prose stays valid.
            r"\b(?:not|never|don't|не|нельзя|without|без|explain|discuss|"
            r"explanations?|descriptions?|reviews?|"
            r"объясн\w*|объясни|"
            r"examples?|checklist|theory|analysis|пример\w*|чеклист\w*|"
            r"теори\w*|анализ\w*)\b", clause[:deliverable_end], re.IGNORECASE,
        ):
            return kind
    return None


def _affirmative_instruction(text: str, start: int) -> bool:
    # Dots within identifiers and decimal tokens do not end a prose clause.
    boundaries = re.finditer(r"[;!?]|(?<!\w)\.|\.(?!\w)", text[:start])
    clause_start = max((match.end() for match in boundaries), default=0)
    prefix = text[clause_start:start]
    line_start = prefix.rfind("\n") + 1
    negation = r"\b(?:not|never|не|нельзя|don't)\b"
    if re.search(negation, prefix[line_start:], re.IGNORECASE):
        return False
    preceding_negations = list(re.finditer(negation, prefix[:line_start], re.IGNORECASE))
    if not preceding_negations:
        return True
    conjunction = r"(?:or|and|nor|или|и|либо)"
    if (
        re.match(r"\s*" + conjunction + r"\b", prefix[line_start:], re.IGNORECASE)
        or re.search(r"\b" + conjunction + r"\s*$", prefix[:line_start], re.IGNORECASE)
    ):
        return False
    # Carry an unfinished negative instruction across wrapped whitespace/prose.
    # Once continued conjunctions are excluded, a prior action permits an
    # independent affirmative command on a later line without punctuation.
    after_negation = prefix[preceding_negations[-1].end():line_start]
    return bool(re.search(
        r"\b(?:define|implement|redefine|reimplement|import|определ\w*|реализ\w*|импорт\w*)\b",
        after_negation, re.IGNORECASE,
    ))


def _has_affirmative_definition(task_text: str, subject: str) -> bool:
    """A prohibition on defining the SUT is not a delivered definition request."""
    return any(
        _affirmative_instruction(task_text, match.start())
        and (
            match.group("defined") in {subject, subject.rsplit(".", 1)[-1]}
            if "." in subject else match.group("defined").rsplit(".", 1)[-1] == subject
        )
        for match in re.finditer(
            r"(?i:\b(?:implement|define|реализ\w*|определ\w*)\s+"
            r"(?:(?:the\s+)?function\s+|функци\w*\s+)?(?:def\s+)?)"
            rf"(?P<defined>{_SOURCE_DOTTED_IDENTIFIER})\s*\(",
            task_text,
        )
    )


def infer_pytest_existing_subjects(task_text: str) -> tuple[str, ...]:
    """Recognize explicit existing subjects from source prose, never candidate code.

    Lost-dot and unqualified spellings need a matching affirmative import.
    Bounds fail closed rather than silently dropping obligations from long text.
    """
    if not isinstance(task_text, str) or len(task_text) > _PYTEST_SUBJECT_SOURCE_CHARS:
        raise ValueError("pytest subject source exceeds bounds")

    def identifier(value: str) -> bool:
        return all(part.isidentifier() and not keyword.iskeyword(part) for part in value.split("."))

    imported_names: dict[str, list[str]] = {}
    imported_modules: set[str] = set()
    import_patterns = (
        rf"\bfrom\s+(?P<module>{_SOURCE_DOTTED_IDENTIFIER})\s+import\s+"
        rf"(?P<name>{_SOURCE_IDENTIFIER})(?!\w|\.[\w])",
        r"\b(?:импорт\w*|import)\s+(?:(?:the\s+)?function\s+|функци\w*\s+)?"
        rf"(?:(?P<name>{_SOURCE_IDENTIFIER})\s+)?(?:from|из)\s+"
        rf"(?P<module>{_SOURCE_DOTTED_IDENTIFIER})(?!\w|\.[\w])",
    )
    for pattern in import_patterns:
        for match in re.finditer(pattern, task_text, re.IGNORECASE):
            module, name = match.group("module"), match.group("name")
            if not _affirmative_instruction(task_text, match.start()) or not identifier(module):
                continue
            if name and identifier(name):
                imported_names.setdefault(name, []).append(module)
            elif name is None:
                imported_modules.add(module)

    subjects: list[str] = []
    existing = r"\b(?:existing|существующ\w*)\s+(?:(?:the\s+)?function\s+|функци\w*\s+)?"
    pattern = (
        existing + rf"(?P<first>{_SOURCE_DOTTED_IDENTIFIER})"
        rf"(?:\s+(?P<lost>{_SOURCE_IDENTIFIER}))?\s*\("
    )
    for match in re.finditer(pattern, task_text, re.IGNORECASE):
        first, lost = match.group("first"), match.group("lost")
        if lost:
            targets = (
                [f"{first}.{lost}"]
                if first in imported_modules or first in imported_names.get(lost, []) else []
            )
        elif "." in first:
            targets = [first]
        else:
            modules = list(dict.fromkeys(imported_names.get(first, [])))
            targets = [f"{modules[0]}.{first}"] if len(modules) == 1 else []
        for target in targets:
            if (
                identifier(target)
                and not _has_affirmative_definition(task_text, target)
                and target not in subjects
            ):
                if len(target) > _PYTEST_SUBJECT_CHARS or len(subjects) >= _PYTEST_SUBJECT_ITEMS:
                    raise ValueError("pytest subjects exceed bounds")
                subjects.append(target)
    return tuple(subjects)


def ground_profile_requirements(
    *,
    shape: str,
    task_text: str,
    signatures: list[str],
    calls: list[str],
    literals: list[str],
    subject_text: str | None = None,
) -> tuple[list[str], list[str], list[str]]:
    """Remove only recognizable category errors from class/test extraction.

    Semantic requirements remain in the observation's objective/contracts/sources.
    Numeric values and actual quoted string values remain correctness constraints.
    """
    role_text = task_text if subject_text is None else subject_text
    imported_or_tested = set(
        re.findall(
            r"\bfrom\s+[\w.]+\s+import\s+(\w+)|"
            r"\b(?:импорт\w*|import)\s+(\w+)\s+(?:из|from)\b|"
            r"(?:для\s+функции|for\s+(?:the\s+)?function)\s+(\w+)\s*\(",
            role_text,
            re.IGNORECASE,
        )
    )
    tested_names = {name for match in imported_or_tested for name in match if name}
    imported_subjects = infer_pytest_existing_subjects(role_text) if shape == "pytest" else ()
    tested_names.update(target.rsplit(".", 1)[-1] for target in imported_subjects)

    def required_definition(signature: str) -> bool:
        match = re.match(r"(?:async\s+)?def\s+(\w+)\s*\(", signature)
        if match is None:
            return True  # The existing schema/validator owns malformed signatures.
        name = match.group(1)
        if shape == "class" and name == "__init__":
            return bool(re.search(r"\b__init__\s*\(", task_text))
        if shape != "pytest" or name not in tested_names:
            return True
        # A visible SUT signature is source context. Retain a separate explicit
        # instruction to define it as part of the delivered answer.
        subjects = [target for target in imported_subjects if target.rsplit(".", 1)[-1] == name]
        return any(_has_affirmative_definition(role_text, target) for target in subjects or [name])

    def normalized_literals(value: str) -> list[str]:
        normalized = normalize_profile_literal(value)
        if len(value) >= 2 and value[0] in {"'", '"'} and value[-1] == value[0]:
            try:
                parsed = ast.literal_eval(value)
            except (SyntaxError, ValueError, MemoryError, RecursionError):
                return [value]
            if isinstance(parsed, str):
                occurrences = _quoted_value_occurrences(task_text, parsed)
                if occurrences and all(
                    _quote_names_identifier(task_text[:start], task_text[end:])
                    for start, end in occurrences
                ):
                    return []
                return [normalized]
        example = _displayed_example_literals(value, task_text)
        if example is not None:
            return example
        if not re.fullmatch(r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*", value):
            return [value]
        actual_string = any(
            not _quote_names_identifier(task_text[:start], task_text[end:])
            for start, end in _quoted_value_occurrences(task_text, value)
        )
        if value in {"True", "False", "None"}:
            # Within these new profiles, raw reserved tokens mean Python
            # constants, whereas repr tokens describe genuine same-name strings.
            if actual_string and _has_reserved_keyword_value(task_text, value):
                return [value, repr(value)]
            return [repr(value)] if actual_string else [value]
        explicit_value = bool(
            re.search(
                r"(?:\bliteral|\bstring\s+value|литерал\w*|строков\w*\s+значени\w*)"
                r"\s*:?\s*" + re.escape(value) + r"\b",
                task_text,
                re.IGNORECASE,
            )
        )
        return [value] if actual_string or explicit_value else []

    # Standard Pydantic validation raises this exception itself. Its behavior
    # requirement must not become a mandatory manual constructor call.
    framework_validation_error = bool(
        shape == "class"
        and re.search(r"\bpydantic\b", task_text, re.IGNORECASE)
        and (error_behaviors := list(re.finditer(
            r"(?:\brais(?:e|es|ed|ing)|\bвызыва(?:ть|ет|ют)|\bвыз(?:вать|овет|овут))"
            r"\s+(?:[`\"'«“‘]\s*)?(?:pydantic\.)?ValidationError\b",
            task_text,
            re.IGNORECASE,
        )))
        # A negated clause does not positively identify framework error behavior.
        # Keep it conservatively even if another matched clause is affirmative.
        and not any(
            re.search(r"\b(?:not|never|не|нельзя)\b[^.;!?\n]*$", task_text[:match.start()], re.IGNORECASE)
            for match in error_behaviors
        )
        and not re.search(r"(?<![\w.])(?:pydantic\s*\.\s*)?ValidationError\s*\(", task_text)
    )

    return (
        [signature for signature in signatures if required_definition(signature)],
        [
            call
            for call in calls
            if not (
                shape == "class"
                and call.rsplit(".", 1)[-1] == "BaseModel"
                and not re.search(re.escape(call) + r"\s*\(", task_text)
            )
            and not (
                framework_validation_error
                and call in {"ValidationError", "pydantic.ValidationError"}
            )
        ],
        list(dict.fromkeys(token for value in literals for token in normalized_literals(value))),
    )


def profile_nodes(tree: ast.AST) -> Iterator[ast.AST]:
    """Exclude prose expression statements, including every nested docstring."""
    pending = [tree]
    while pending:
        node = pending.pop()
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            continue
        yield node
        pending.extend(ast.iter_child_nodes(node))


def _scope_bindings(body: list[ast.stmt]) -> set[str]:
    """Collect lexical bindings without leaking imports from nested definitions."""
    names: set[str] = set()
    pending: list[ast.AST] = list(body)
    while pending:
        node = pending.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
            continue
        if isinstance(node, ast.Lambda):
            continue
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            # Comprehension targets have their own scope; assignment expressions
            # in the expressions still bind in the containing scope.
            expressions = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            pending.extend(expressions)
            for generator in node.generators:
                pending.extend([generator.iter, *generator.ifs])
            continue
        if isinstance(node, ast.Import):
            names.update(item.asname or item.name.split(".")[0] for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            names.update(item.asname or item.name for item in node.names if item.name != "*")
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.add(node.id)
        elif isinstance(node, ast.ExceptHandler) and node.name is not None:
            names.add(node.name)
        pending.extend(ast.iter_child_nodes(node))
    return names


def _argument_bindings(arguments: ast.arguments) -> set[str]:
    return {
        argument.arg
        for argument in [
            *arguments.posonlyargs,
            *arguments.args,
            *arguments.kwonlyargs,
            *([arguments.vararg] if arguments.vararg is not None else []),
            *([arguments.kwarg] if arguments.kwarg is not None else []),
        ]
    }


def has_unbound_framework_reference(tree: ast.Module) -> bool:
    """Catch obvious absent pytest/Pydantic bindings without importing candidate code.

    This checks lexical names, including function-local imports and fixture
    parameters. It is not full runtime name/order/dependency resolution and does
    not require external SUT modules such as calculator to exist on this host.
    """
    postponed_annotations = any(
        isinstance(node, ast.ImportFrom)
        and node.module == "__future__"
        and any(item.name == "annotations" for item in node.names)
        for node in tree.body
    )

    def unbound(
        node: ast.AST,
        bindings: set[str],
        closure_bindings: set[str] | None = None,
    ) -> bool:
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            return node.id in _FRAMEWORK_NAMES and node.id not in bindings
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            defaults = [
                *node.args.defaults,
                *(value for value in node.args.kw_defaults if value is not None),
            ]
            outer: list[ast.AST] = list(defaults)
            if not isinstance(node, ast.Lambda):
                outer.extend(node.decorator_list)
                if not postponed_annotations:
                    if node.returns is not None:
                        outer.append(node.returns)
                    for argument in [
                        *node.args.posonlyargs,
                        *node.args.args,
                        *node.args.kwonlyargs,
                        *([node.args.vararg] if node.args.vararg else []),
                        *([node.args.kwarg] if node.args.kwarg else []),
                    ]:
                        if argument.annotation is not None:
                            outer.append(argument.annotation)
            if any(unbound(value, bindings, closure_bindings) for value in outer):
                return True
            enclosing = bindings if closure_bindings is None else closure_bindings
            if isinstance(node, ast.Lambda):
                return unbound(node.body, enclosing | _argument_bindings(node.args))
            local = enclosing | _argument_bindings(node.args) | _scope_bindings(node.body)
            return any(unbound(value, local) for value in node.body)
        if isinstance(node, ast.ClassDef):
            outer = [
                *node.bases,
                *node.decorator_list,
                *(keyword.value for keyword in node.keywords),
            ]
            if any(unbound(value, bindings, closure_bindings) for value in outer):
                return True
            local = bindings | _scope_bindings(node.body)
            # Class namespaces are visible during class construction, but are
            # not enclosing lexical scopes of methods/lambdas/comprehensions.
            enclosing = bindings if closure_bindings is None else closure_bindings
            return any(unbound(value, local, enclosing) for value in node.body)
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            local = set(bindings if closure_bindings is None else closure_bindings)
            for index, generator in enumerate(node.generators):
                iterable_bindings = bindings if index == 0 else local
                if unbound(
                    generator.iter, iterable_bindings, closure_bindings if index == 0 else None
                ):
                    return True
                local.update(
                    target.id
                    for target in ast.walk(generator.target)
                    if isinstance(target, ast.Name) and isinstance(target.ctx, ast.Store)
                )
                if any(unbound(condition, local) for condition in generator.ifs):
                    return True
            expressions = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            return any(unbound(value, local) for value in expressions)
        if isinstance(node, ast.AnnAssign) and postponed_annotations:
            return unbound(node.target, bindings, closure_bindings) or (
                node.value is not None and unbound(node.value, bindings, closure_bindings)
            )
        return any(
            unbound(child, bindings, closure_bindings) for child in ast.iter_child_nodes(node)
        )

    bindings = _scope_bindings(tree.body)
    return any(unbound(node, bindings) for node in tree.body)


def has_profile_target(tree: ast.Module, shape: str) -> bool:
    if shape == "class":
        return any(isinstance(node, ast.ClassDef) for node in tree.body)
    tests = [
        node
        for node in tree.body
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
        and node.name.startswith("test_")
    ]
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name.startswith("Test"):
            tests.extend(
                method
                for method in node.body
                if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef))
                and method.name.startswith("test_")
            )
    # Reject an empty test even when another test supplies a valid target.
    return bool(tests) and all(
        any(
            not isinstance(statement, ast.Pass)
            and not (isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Constant))
            for statement in test.body
        )
        for test in tests
    )


def profile_literals(nodes: tuple[ast.AST, ...]) -> frozenset[str]:
    signed = {
        id(node.operand): str(
            -node.operand.value if isinstance(node.op, ast.USub) else node.operand.value
        )
        for node in nodes
        if isinstance(node, ast.UnaryOp)
        and isinstance(node.op, (ast.USub, ast.UAdd))
        and isinstance(node.operand, ast.Constant)
        and isinstance(node.operand.value, (int, float))
    }
    values = set(signed.values())
    for node in nodes:
        if not isinstance(node, ast.Constant) or id(node) in signed:
            continue
        if isinstance(node.value, str):
            values.add(repr(node.value))
        elif node.value is None or isinstance(node.value, (str, int, float, bytes)):
            values.add(str(node.value))
    return frozenset(values)


def _dotted_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = _dotted_name(node.value)
        return f"{parent}.{node.attr}" if parent else None
    return None


def _import_aliases(nodes: tuple[ast.AST, ...]) -> dict[str, str]:
    aliases: dict[str, str] = {}
    for node in nodes:
        if isinstance(node, ast.Import):
            aliases.update(
                (
                    item.asname or item.name.split(".")[0],
                    item.name if item.asname else item.name.split(".")[0],
                )
                for item in node.names
            )
        elif isinstance(node, ast.ImportFrom) and node.module is not None:
            aliases.update(
                (item.asname or item.name, f"{node.module}.{item.name}")
                for item in node.names
                if item.name != "*"
            )
    return aliases


def _resolve_alias(name: str, aliases: dict[str, str]) -> str:
    root, _, suffix = name.partition(".")
    return aliases.get(root, root) + (f".{suffix}" if suffix else "")


def has_imported_target_call(
    tree: ast.Module,
    target: str,
    *,
    call_predicate: Callable[[ast.Call], bool] | None = None,
    class_base_target: str | None = None,
) -> bool:
    """Require a real imported SUT call, ignoring obvious lexical substitutions.

    This is bounded static evidence, not execution, dependency resolution, or
    full control-flow analysis. A conflicting binding in a scope conservatively
    masks its import; unrelated fixtures and dependency mocks remain allowed.
    """
    scopes = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
    comprehensions = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)

    def scope_aliases(
        body: list[ast.stmt],
        inherited: dict[str, str],
        arguments: set[str],
    ) -> dict[str, str]:
        nodes: list[ast.AST] = []
        pending: list[ast.AST] = list(body)
        while pending:
            node = pending.pop()
            nodes.append(node)
            if isinstance(node, comprehensions):
                # Walrus targets bind outside the comprehension; generator
                # targets stay inside it. Nested lambdas still own their body.
                expressions = (
                    [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
                )
                pending.extend(expressions)
                for generator in node.generators:
                    pending.extend([generator.iter, *generator.ifs])
            elif not isinstance(node, scopes):
                pending.extend(ast.iter_child_nodes(node))
        masked = set(arguments)
        imported: dict[str, str] = {}
        for node in nodes:
            if isinstance(node, ast.ImportFrom) and node.level:
                # Relative modules cannot establish the requested absolute identity.
                masked.update(item.asname or item.name for item in node.names)
                continue
            for name, canonical in _import_aliases((node,)).items():
                if name in imported and imported[name] != canonical:
                    masked.add(name)
                imported[name] = canonical
        aliases = {**inherited, **imported}
        for node in nodes:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                masked.add(node.name)
            elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                masked.add(node.id)
            elif isinstance(node, ast.ExceptHandler) and node.name:
                masked.add(node.name)
            elif isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
                attribute = _dotted_name(node)
                if attribute and _resolve_alias(attribute, aliases) in {target, class_base_target}:
                    masked.add(attribute.split(".")[0])
        return {name: value for name, value in aliases.items() if name not in masked}

    def contains_call(
        node: ast.AST,
        aliases: dict[str, str],
        closure: dict[str, str] | None = None,
        in_model: bool = False,
    ) -> bool:
        if isinstance(node, ast.Call):
            name = _dotted_name(node.func)
            if (
                (class_base_target is None or in_model)
                and name
                and name.split(".")[0] in aliases
                and _resolve_alias(name, aliases) == target
                and (call_predicate is None or call_predicate(node))
            ):
                return True
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            outer = [
                *node.args.defaults,
                *(value for value in node.args.kw_defaults if value is not None),
            ]
            if not isinstance(node, ast.Lambda):
                outer.extend(node.decorator_list)
            if any(contains_call(value, aliases, closure, in_model) for value in outer):
                return True
            enclosing = aliases if closure is None else closure
            arguments = _argument_bindings(node.args)
            if isinstance(node, ast.Lambda):
                local = {name: value for name, value in enclosing.items() if name not in arguments}
                return contains_call(node.body, local, in_model=in_model)
            local = scope_aliases(node.body, enclosing, arguments)
            return any(contains_call(child, local, in_model=in_model) for child in node.body)
        if isinstance(node, ast.ClassDef):
            enclosing = aliases if closure is None else closure
            local = scope_aliases(node.body, aliases, set())
            # Positively identify direct BaseModel subclasses only. Class-local
            # rebindings affect Field but cannot change evaluated base identity.
            model = class_base_target is not None and any(
                (name := _dotted_name(base)) is not None
                and name.split(".")[0] in aliases
                and _resolve_alias(name, aliases) == class_base_target
                for base in node.bases
            )
            return any(contains_call(child, local, enclosing, model) for child in node.body)
        if isinstance(node, comprehensions):
            local = dict(aliases if closure is None else closure)
            for index, generator in enumerate(node.generators):
                if contains_call(
                    generator.iter, aliases if index == 0 else local, in_model=in_model
                ):
                    return True
                for binding in ast.walk(generator.target):
                    if isinstance(binding, ast.Name):
                        local.pop(binding.id, None)
                if any(
                    contains_call(condition, local, in_model=in_model)
                    for condition in generator.ifs
                ):
                    return True
            values = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            return any(contains_call(value, local, in_model=in_model) for value in values)
        return any(
            contains_call(child, aliases, closure, in_model) for child in ast.iter_child_nodes(node)
        )

    aliases = scope_aliases(tree.body, {}, set())
    return any(contains_call(node, aliases) for node in tree.body)


def has_invalid_pydantic_field_api(tree: ast.Module) -> bool:
    """Reject the known Field keyword error statically, without Pydantic imports."""
    return has_imported_target_call(
        tree,
        "pydantic.Field",
        class_base_target="pydantic.BaseModel",
        call_predicate=lambda call: any(
            keyword.arg == "strip_whitespace" for keyword in call.keywords
        ),
    )


def profile_calls(nodes: tuple[ast.AST, ...]) -> frozenset[str]:
    """Canonicalize real imported call expressions while retaining visible spellings."""
    aliases = _import_aliases(nodes)
    calls: set[str] = set()
    for node in nodes:
        if not isinstance(node, ast.Call) or (name := _dotted_name(node.func)) is None:
            continue
        calls.add(name)
        if name.split(".")[0] in aliases:
            resolved = _resolve_alias(name, aliases)
            calls.update((resolved, resolved.rsplit(".", 1)[-1]))
    return frozenset(calls)


def has_forbidden_profile_operation(tree: ast.Module) -> bool:
    """Block obvious dynamic, filesystem and process operations, including import aliases.

    This is a conservative static check, not a sandbox or a proof that arbitrary
    dependencies are safe. Ordinary Pydantic/pytest imports and decorators are allowed.
    """
    nodes = tuple(ast.walk(tree))
    aliases = _import_aliases(nodes)

    def resolve(name: str) -> str:
        return _resolve_alias(name, aliases)

    # Track obvious Path instances so their .replace/.remove operations are not
    # confused with ordinary string or collection methods with the same name.
    for node in nodes:
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, ast.Call):
            dotted = _dotted_name(node.value.func)
            if dotted is not None and resolve(dotted) in {
                "pathlib.Path",
                "pathlib.PosixPath",
                "pathlib.WindowsPath",
            }:
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                aliases.update(
                    (target.id, resolve(dotted))
                    for target in targets
                    if isinstance(target, ast.Name)
                )

    def forbidden(name: str) -> bool:
        resolved = resolve(name)
        root = resolved.split(".")[0]
        tail = resolved.rsplit(".", 1)[-1]
        return (
            resolved in _BUILTIN_OPERATIONS
            or root in {"builtins", "__builtins__"}
            and tail in _BUILTIN_OPERATIONS
            or root in _PROCESS_MODULES
            and tail in _PROCESS_OPERATIONS
            or resolved.startswith(("os.exec", "os.spawn", "os.fork"))
            or root in {"os", "pathlib", "shutil", "tempfile", "io"}
            and tail in _SCOPED_FILESYSTEM_CALLS | _FILESYSTEM_CALLS | _PROCESS_CALLS
            or root == "importlib"
            and tail == "import_module"
        )

    for node in nodes:
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and forbidden(node.id):
            return True
        if isinstance(node, ast.Attribute):
            dotted = _dotted_name(node)
            if dotted is not None and forbidden(dotted):
                return True
            if isinstance(node.value, ast.Call):
                receiver = _dotted_name(node.value.func)
                if receiver is not None and forbidden(f"{resolve(receiver)}.{node.attr}"):
                    return True
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "getattr"
        ):
            if len(node.args) >= 2 and isinstance(node.args[1], ast.Constant):
                attribute = node.args[1].value
                receiver = _dotted_name(node.args[0])
                if (
                    isinstance(attribute, str)
                    and receiver is not None
                    and forbidden(f"{receiver}.{attribute}")
                ):
                    return True
    return False
