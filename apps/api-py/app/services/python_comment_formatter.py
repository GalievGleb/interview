"""Conservative, parse-only presentation of comments in closed Python fences."""

from __future__ import annotations

import ast
import io
import re
import tokenize

_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})([^\r\n]*)$")
_METADATA = re.compile(
    r"^#!|\bcoding\s*[:=]|"
    r"\b(?:type\s*:|noqa\b|nosec\b|"
    r"(?:fmt|ruff|pylint|pyright|mypy|pyre|isort|yapf|pragma)\s*:)|"
    r"^#\s*[a-z][a-z0-9_-]*\s*:",
    re.IGNORECASE,
)
_IGNORED_TOKENS = {tokenize.COMMENT, tokenize.NL, tokenize.ENCODING, tokenize.ENDMARKER}


def _executable_tokens(tokens: list[tokenize.TokenInfo]) -> list[tuple[int, str]]:
    # Positions and comment-only NLs change; indentation and executable lexemes must not.
    return [
        (token.type, "" if token.type == tokenize.NEWLINE else token.string)
        for token in tokens
        if token.type not in _IGNORED_TOKENS
    ]


def _format_block(code: str) -> str:
    lines = code.splitlines(keepends=True)
    endings = {"\r\n" if line.endswith("\r\n") else "\n"
               for line in lines if line.endswith("\n")}
    if len(endings) != 1 or any("\r" in line.removesuffix("\r\n") for line in lines):
        return code
    newline = next(iter(endings))
    try:
        original_ast = ast.dump(ast.parse(code, type_comments=True))
        tokens = list(tokenize.generate_tokens(io.StringIO(code).readline))
        if any(token.type == tokenize.COMMENT and _METADATA.search(token.string)
               for token in tokens):
            return code

        edits: dict[int, int] = {}
        additions: dict[int, list[str]] = {}
        pending: list[str] = []
        statement_indent: str | None = None
        for token in tokens:
            if token.type == tokenize.COMMENT:
                row, column = token.start
                if lines[row - 1][:column].strip():
                    edits[row - 1] = column
                    pending.append(token.string)
                elif pending:
                    # Moving earlier inline comments past this would reverse comment order.
                    return code
            elif token.type == tokenize.NEWLINE:
                if pending:
                    additions[token.end[0] - 1] = [
                        (statement_indent or "") + comment + newline for comment in pending
                    ]
                    pending = []
                statement_indent = None
            elif token.type not in {
                tokenize.NL, tokenize.INDENT, tokenize.DEDENT, tokenize.ENDMARKER,
                tokenize.ENCODING,
            } and statement_indent is None:
                first_line = lines[token.start[0] - 1]
                statement_indent = first_line[:len(first_line) - len(first_line.lstrip(" \t"))]
        if pending or not edits:
            return code
        formatted_lines: list[str] = []
        for index, line in enumerate(lines):
            if index in edits:
                line = line[:edits[index]].rstrip(" \t") + newline
            formatted_lines.append(line)
            formatted_lines.extend(additions.get(index, ()))
        candidate = "".join(formatted_lines)
        if ast.dump(ast.parse(candidate, type_comments=True)) != original_ast:
            return code
        candidate_tokens = list(tokenize.generate_tokens(io.StringIO(candidate).readline))
        if _executable_tokens(candidate_tokens) != _executable_tokens(tokens):
            return code
        return candidate
    except (SyntaxError, ValueError, tokenize.TokenError, RecursionError):
        return code


def format_python_line_comments(answer: str) -> str:
    """Move genuine inline comments after their logical statement, or preserve input.

    Unknown/unterminated Markdown fences, mixed newlines, tool metadata and
    interleaved standalone comments are conservative fallbacks. Code is never run.
    """
    lines = answer.splitlines(keepends=True)
    blocks: list[tuple[int, int]] = []
    opening: tuple[int, str, bool] | None = None
    for index, line in enumerate(lines):
        match = _FENCE.fullmatch(line.removesuffix("\n").removesuffix("\r"))
        if match is None:
            # Indented/quoted fences need a Markdown container parser; leave them alone.
            if re.match(r"^\s*(?:>\s*)?[`~]{3,}", line):
                return answer
            continue
        delimiter, info = match.groups()
        if opening is None:
            opening = (index, delimiter, info.strip().lower() in {"python", "py"})
        else:
            start, opened, is_python = opening
            if (delimiter[0] != opened[0] or len(delimiter) < len(opened)
                    or info.strip()):
                return answer
            if is_python:
                blocks.append((start + 1, index))
            opening = None
    if opening is not None:
        return answer
    for start, end in reversed(blocks):
        lines[start:end] = [_format_block("".join(lines[start:end]))]
    return "".join(lines)
