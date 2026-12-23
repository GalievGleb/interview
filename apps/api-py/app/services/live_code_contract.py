"""Bounded delivery checks for explicit live coding requests, not theory answers."""

from __future__ import annotations

import ast
import re

from app.services.python_screen_profiles import (
    has_imported_target_call,
    has_unbound_framework_reference,
)

_REQUEST = re.compile(
    r"(?:напиши(?:те)?|написать|реализуй(?:те)?|реализовать|покажи(?:те)?)"
    r"[^.!?\n]{0,120}(?:код|функц|декоратор|скрипт|sql|запрос|класс|тест|pytest|pydantic[- ]?модел)|"
    r"write\s+(?:(?:a|an|the)\s+)?(?:code|function|class|decorator|sql|query|script)\b|"
    r"implement\s+(?:a\s+)?(?:function|class|decorator)\b|"
    r"(?:write|implement)\s+(?:(?:a|an|the)\s+)?(?:pytest\s+)?tests?\b|"
    r"(?:write|implement)\s+(?:(?:a|an|the)\s+)?pydantic\s+model\b",
    re.IGNORECASE,
)
_DIRECT_CODE_REQUEST = re.compile(
    r"^(?:вот\s+сейчас\s+мне|мне\s+нужен|нужен)\s+"
    r"(?:(?:нормальный|готовый|полный|рабочий|актуальный)\s+){0,2}код\b",
    re.IGNORECASE,
)
_NON_PROGRAM_CODE = re.compile(
    r"^\s+(?:подтверждения|активации|доступа|из\s+письма|ошибки)\b",
    re.IGNORECASE,
)
_NO_CODE = re.compile(
    r"\b(?:без\s+кода|не\s+пиши(?:те)?|писать\b.{0,240}\bне\s+надо|не\s+нужен)\b",
    re.IGNORECASE,
)
_QUOTED_MENTION = re.compile(r"""«[^»]*»|“[^”]*”|„[^“]*“|"[^"]*"|‘[^’]*’|'[^']*'""")
_FENCED_CODE = re.compile(
    r"^```(?P<language>[^\n`]*)\n(?P<code>[\s\S]+?)\n```[ \t]*(?:\n|$)", re.MULTILINE
)


def requires_code_delivery(question: str) -> bool:
    # The previous task can ask for code while the latest candidate phrase asks
    # an independent theory question. Only the latest request owns the contract.
    current = question.rsplit("\nУточнение кандидата:\n", 1)[-1]
    if _REQUEST.search(current):
        return True
    # Keep quotation ownership across sentence/newline boundaries. Non-whitespace
    # masking preserves clause length, including quoted text at the 240-char cap.
    nominal = _QUOTED_MENTION.sub(lambda match: "#" * len(match[0]), current)
    for sentence in re.split(r"[.!?\n]+", nominal):
        clause = sentence.strip()
        if len(clause) > 240:
            continue
        match = _DIRECT_CODE_REQUEST.match(clause)
        if match and not _NON_PROGRAM_CODE.match(clause[match.end():]) and not _NO_CODE.search(clause):
            return True
    return False


def _requested_test_target(question: str) -> str | None:
    """Recognize explicit named-module SUT contracts, not arbitrary task prose."""
    current = question.rsplit("\nУточнение кандидата:\n", 1)[-1].replace("`", "")
    if not requires_code_delivery(current) or not re.search(
        r"\b(?:tests?|pytest)\b|\bтест\w*", current, re.IGNORECASE
    ):
        return None
    identifier = r"[A-Za-z_]\w*"
    module = rf"{identifier}(?:\.{identifier})*"
    match = re.search(
        rf"(?:для\s+функции|for\s+(?:the\s+)?(?:function\s+)?)\s*"
        rf"(?P<function>{identifier})\s*(?:\([^\n)]*\))?\s*"
        rf"(?:из\s+модуля|(?:from|in)\s+(?:the\s+)?module)\s+(?P<module>{module})",
        current,
        re.IGNORECASE,
    )
    if match:
        target = f"{match['module']}.{match['function']}"
    else:
        qualified = re.search(
            rf"(?:для\s+функции|for\s+(?:the\s+)?(?:function\s+)?)\s*"
            rf"(?P<target>{module}\.{identifier})(?=$|[\s(,;:!?]|\.(?:\s|$))",
            current,
            re.IGNORECASE,
        )
        if qualified is None:
            return None
        target = qualified["target"]
    function = re.escape(target.rsplit(".", 1)[-1])
    if re.search(
        r"(?:implement|define|write|реализ\w*|определ\w*|напиши(?:те)?)\s+"
        r"(?:(?:the\s+)?function\s+|функци\w*\s+)?"
        rf"(?:{re.escape(target)}|{function})\b",
        current,
        re.IGNORECASE,
    ):
        return None
    return target


def has_complete_code_block(answer: str, *, question: str = "") -> bool:
    delivered = False
    target = _requested_test_target(question)
    for match in _FENCED_CODE.finditer(answer):
        code = match.group("code").strip("\r\n")
        if not code.strip():
            continue
        delivered = True
        if match.group("language").strip().casefold() not in {"python", "py", "python3"}:
            continue
        try:
            tree = ast.parse(code, mode="exec")
            if has_unbound_framework_reference(tree):
                return False
            if target is not None and not has_imported_target_call(tree, target):
                return False
        except (SyntaxError, ValueError, MemoryError, RecursionError):
            return False
    return delivered
