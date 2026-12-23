"""Bounded static diagnostics for rejected Python module drafts; never execute code."""

from __future__ import annotations

import ast
import json
from typing import Any

from app.services.python_screen_profiles import has_disallowed_dependency_import
from app.services.screen_answer_validator import (
    MAX_ANSWER_CHARS,
    ScreenAnswerIssueCode,
    ScreenAnswerValidationInput,
    ScreenAnswerValidationResult,
    _extract_fenced_code,
)


def build_python_repair_feedback(
    data: ScreenAnswerValidationInput,
    result: ScreenAnswerValidationResult,
) -> dict[str, Any]:
    """Describe existing rejection findings, without changing admission or policy."""
    if (
        result.valid
        or data.code_language != "python"
        or data.python_shape not in ("class", "pytest")
    ):
        return {}
    codes = [code.value for code in result.issue_codes if isinstance(code, ScreenAnswerIssueCode)]
    feedback: dict[str, Any] = {"issue_codes": list(dict.fromkeys(codes))}
    if (
        ScreenAnswerIssueCode.INVALID_INPUT in result.issue_codes
        or ScreenAnswerIssueCode.INPUT_TOO_LARGE in result.issue_codes
        or not isinstance(data.answer, str)
        or len(data.answer) > MAX_ANSWER_CHARS
    ):
        return feedback
    policy = data.allowed_python_dependencies
    if policy is not None:
        feedback["allowed_external_dependencies"] = list(policy)
    if len(json.dumps(feedback, ensure_ascii=False)) > 8192:
        return {"issue_codes": feedback["issue_codes"]}
    extracted = _extract_fenced_code(data.answer, expected_language="python")
    if isinstance(extracted, ScreenAnswerIssueCode):
        return feedback
    try:
        tree = ast.parse(extracted[1])
    except SyntaxError as error:
        feedback["syntax_error"] = {
            "line": error.lineno,
            "column": error.offset,
            "message": error.msg[:200],
        }
    except (ValueError, MemoryError, RecursionError):
        return feedback
    else:
        nodes: list[ast.AST] = []
        for node in ast.walk(tree):
            if len(nodes) == 20_000:
                return feedback
            nodes.append(node)
        if (
            policy is not None
            and ScreenAnswerIssueCode.PYTHON_DEPENDENCY_NOT_ALLOWED in result.issue_codes
        ):
            entries: list[dict[str, Any]] = []
            omitted = 0
            for node in nodes:
                imports: list[tuple[ast.Import | ast.ImportFrom, str]] = []
                if isinstance(node, ast.Import):
                    imports = [
                        (ast.Import(names=[alias]), alias.name.split(".")[0])
                        for alias in node.names
                    ]
                elif isinstance(node, ast.ImportFrom):
                    imports = [(node, "." * node.level + (node.module or "").split(".")[0])]
                for individual, root in imports:
                    if has_disallowed_dependency_import(
                        ast.Module(body=[individual], type_ignores=[]), policy
                    ):
                        if len(entries) < 16 and len(root) <= 128:
                            entries.append({"root": root, "line": node.lineno})  # type: ignore[attr-defined]
                        else:
                            omitted += 1
            feedback["forbidden_imports"] = entries
            if omitted:
                feedback["forbidden_imports_omitted"] = omitted
    if len(json.dumps(feedback, ensure_ascii=False)) > 8192:
        return {"issue_codes": feedback["issue_codes"]}
    return feedback
