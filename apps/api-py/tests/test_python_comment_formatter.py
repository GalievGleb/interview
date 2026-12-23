from __future__ import annotations

import ast
import io
import tokenize

import pytest

from app.services.python_comment_formatter import format_python_line_comments


def _syntax_tokens(code: str) -> list[tuple[int, str]]:
    ignored = {tokenize.COMMENT, tokenize.NL, tokenize.ENCODING, tokenize.ENDMARKER}
    return [
        (token.type, "" if token.type == tokenize.NEWLINE else token.string)
        for token in tokenize.generate_tokens(io.StringIO(code).readline)
        if token.type not in ignored
    ]


def test_python_comment_layout_preserves_prose_strings_and_idempotence() -> None:
    source = 'До кода.\n```python\nx = "# literal"  # Сохранить строку.\nprint(x)  # Вывести строку.\n```\nПосле кода.'
    expected = 'До кода.\n```python\nx = "# literal"\n# Сохранить строку.\nprint(x)\n# Вывести строку.\n```\nПосле кода.'
    assert format_python_line_comments(source) == expected
    assert format_python_line_comments(expected) == expected
    before = source.split("```python\n")[1].split("```")[0]
    after = expected.split("```python\n")[1].split("```")[0]
    assert ast.dump(ast.parse(before)) == ast.dump(ast.parse(after))
    assert _syntax_tokens(before) == _syntax_tokens(after)


@pytest.mark.parametrize(("code", "expected"), [
    ('x = 1  # one\n', 'x = 1\n# one\n'),
    ('def add(a, b):\n    return a + b  # sum\n',
     'def add(a, b):\n    return a + b\n    # sum\n'),
    ('if ready:\n    if value:\n        use(value)  # nested\n',
     'if ready:\n    if value:\n        use(value)\n        # nested\n'),
    ('values = [\n    1,  # first\n    2,  # second\n]  # list\n',
     'values = [\n    1,\n    2,\n]\n# first\n# second\n# list\n'),
    ('result = call(\n    # keep standalone exactly  \n    1,  # argument\n    2,\n)\n',
     'result = call(\n    # keep standalone exactly  \n    1,\n    2,\n)\n# argument\n'),
    ('@pytest.mark.parametrize(\n    "a,b,total",  # parameters\n    [(2, 3, 5), (-1, 1, 0)],  # examples\n)\ndef test_add(a, b, total):\n    assert add(a, b) == total  # check\n',
     '@pytest.mark.parametrize(\n    "a,b,total",\n    [(2, 3, 5), (-1, 1, 0)],\n)\n# parameters\n# examples\ndef test_add(a, b, total):\n    assert add(a, b) == total\n    # check\n'),
    ('@decorate  # decorator\ndef target():\n    pass\n',
     '@decorate\n# decorator\ndef target():\n    pass\n'),
    ('result = 1 + \\\n    2  # continuation\n', 'result = 1 + \\\n    2\n# continuation\n'),
    ('def use():\n\treturn 1  # tab\n', 'def use():\n\treturn 1\n\t# tab\n'),
    ('x = 1  # CRLF\r\nprint(x)  # output\r\n',
     'x = 1\r\n# CRLF\r\nprint(x)\r\n# output\r\n'),
    ('text = """# inside\nmore # literal\n"""  # actual\n',
     'text = """# inside\nmore # literal\n"""\n# actual\n'),
    ('def doc():\n    """Keep # docstring."""\n    return f"# {value}"  # actual\n',
     'def doc():\n    """Keep # docstring."""\n    return f"# {value}"\n    # actual\n'),
    ('mapping = {"a": 1,  # entry\n           "b": 2}  # mapping\n',
     'mapping = {"a": 1,\n           "b": 2}\n# entry\n# mapping\n'),
    ('if ready: use()  # suite\n', 'if ready: use()\n# suite\n'),
])
def test_python_comment_layout_preserves_ast_and_syntax(code: str, expected: str) -> None:
    newline = "\r\n" if "\r\n" in code else "\n"
    answer = f"```python{newline}{code}```"
    wanted = f"```python{newline}{expected}```"
    assert format_python_line_comments(answer) == wanted
    assert format_python_line_comments(wanted) == wanted
    assert ast.dump(ast.parse(code, type_comments=True)) == ast.dump(
        ast.parse(expected, type_comments=True)
    )
    assert _syntax_tokens(code) == _syntax_tokens(expected)


def test_python_comment_layout_multiple_blocks_py_and_fence_delimiters() -> None:
    source = 'Before\n````py\nx = 1  # first\n````\nMiddle\n~~~Python\ny = 2  # second\n~~~~\nAfter'
    expected = 'Before\n````py\nx = 1\n# first\n````\nMiddle\n~~~Python\ny = 2\n# second\n~~~~\nAfter'
    assert format_python_line_comments(source) == expected
    assert format_python_line_comments(expected) == expected
    for before, after in [('x = 1  # first\n', 'x = 1\n# first\n'),
                          ('y = 2  # second\n', 'y = 2\n# second\n')]:
        assert ast.dump(ast.parse(before)) == ast.dump(ast.parse(after))
        assert _syntax_tokens(before) == _syntax_tokens(after)


@pytest.mark.parametrize("answer", [
    '```python\nx = "# literal"\n# standalone  \n```',
    '```python\ndef f():\n    """# docstring"""\n    return f"# {value}"\n```',
    '```python\nx = 1\n```',
    '```python\ndef broken(:  # bad\n```',
    '```python\nx = (1  # unclosed\n```',
    '```python\nx = 1  # no closing fence\n',
    '```python\nx = 1  # wrong delimiter\n~~~',
    '```python\nx = 1  # ambiguous nested fence\n```py\ny = 2\n```',
    '```python extra\nx = 1  # ambiguous language\n```',
    '> ```python\n> x = 1  # quoted\n> ```',
    '    ```python\n    x = 1  # indented Markdown\n    ```',
    '```sql\nSELECT 1; -- SQL\n```\n```json\n{"x": "# JSON"}\n```',
    '```javascript\nx = 1; // other\n```',
    'x = 1  # unfenced Python',
    '```python\nx = 1  # ordinary\r\ny = 2\n```',
    '```python\nresult = call(  # first\n    # standalone must follow first\n    1,\n)\n```',
])
def test_python_comment_layout_negative_controls(answer: str) -> None:
    assert format_python_line_comments(answer) == answer


@pytest.mark.parametrize("metadata", [
    '#!/usr/bin/python', '# -*- coding: utf-8 -*-', '# coding=utf-8',
    '# type: int', '# type: ignore[assignment]', '# noqa: F401', '# fmt: skip',
    '# ruff: noqa', '# pylint: disable=invalid-name', '# pyright: ignore', '# nosec B101',
    '# isort: skip', '# yapf: disable', '# pragma: no cover',
    '# Explanation # noqa: F401', '# Reason; pylint: disable=invalid-name',
])
def test_python_comment_layout_preserves_whole_metadata_block(metadata: str) -> None:
    prefix = f"{metadata}\n" if metadata.startswith(("#!", "# coding", "# -*-")) else ""
    inline = "" if prefix else f"  {metadata}"
    answer = f"```python\n{prefix}x = 1{inline}\ny = 2  # ordinary\n```"
    assert format_python_line_comments(answer) == answer
