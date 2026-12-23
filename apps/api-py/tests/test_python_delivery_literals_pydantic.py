"""Closed static regressions; generated candidate code is never executed."""

import ast
import io
import json
import tokenize
from pathlib import Path

import pytest
from test_python_screen_profiles import _observation

from app.services.python_screen_profiles import (
    ground_profile_requirements,
    profile_literals,
    profile_nodes,
)
from app.services.screen_answer_validator import (
    ScreenAnswerValidationInput,
    StableCoverageRequirement,
    validate_screen_answer,
)
from app.services.screen_task_pipeline import run_screen_task_pipeline
from app.services.screen_task_state import deserialize_screen_task_state

PRESENTED_COMMENT_LAYOUT = json.loads(
    (Path(__file__).parent / "fixtures" / "python_comment_layout_presented.json").read_text(
        encoding="utf-8"
    )
)


def assert_presented_code_equivalent(raw_answer, expected_answer, actual_answer):
    """Parse the unchanged raw fixture, independent golden and returned code; never run it."""
    raw_code = raw_answer.split("```python\n", 1)[1].rsplit("\n```", 1)[0]
    expected_code = expected_answer.split("```python\n", 1)[1].rsplit("\n```", 1)[0]
    actual_code = actual_answer.split("```python\n", 1)[1].rsplit("\n```", 1)[0]
    raw_ast = ast.dump(ast.parse(raw_code, type_comments=True))
    assert ast.dump(ast.parse(expected_code, type_comments=True)) == raw_ast
    assert ast.dump(ast.parse(actual_code, type_comments=True)) == raw_ast

    def executable_tokens(code):
        ignored = {tokenize.COMMENT, tokenize.NL, tokenize.ENCODING, tokenize.ENDMARKER}
        return [
            (token.type, "" if token.type == tokenize.NEWLINE else token.string)
            for token in tokenize.generate_tokens(io.StringIO(code).readline)
            if token.type not in ignored
        ]

    raw_tokens = executable_tokens(raw_code)
    assert executable_tokens(expected_code) == raw_tokens
    assert executable_tokens(actual_code) == raw_tokens


# Exact closed synthetic provider observation/last repair captured before this fix.
SAVED_PYTEST_OBSERVATION = '{\n  "task_kind": "code",\n  "response_kind": "code_solution",\n  "correction_mode": "exact_new",\n  "objective": "Write a complete pytest test file for the existing calculator.add(a, b) function, importing it rather than redefining it, using pytest.mark.parametrize for the specified cases, pytest.approx for float comparison, and a separate pytest.raises test for TypeError.",\n  "public_contract": [\n    "The delivered file must be a complete pytest test file with imports.",\n    "The test file must import the existing calculator.add function; it must not define add again.",\n    "The test file must use pytest.mark.parametrize.",\n    "The test file must verify add(2, 3) == 5, add(-4, 1) == -3, and add(1.25, 2.5) == 3.75.",\n    "For float comparison, pytest.approx must be used.",\n    "add(\'3\', 2) must raise TypeError, tested in a separate pytest.raises test."\n  ],\n  "constraints": [\n    "Do not redefine calculator.add.",\n    "Use pytest.mark.parametrize for the listed cases.",\n    "Use pytest.approx for float comparison.",\n    "Provide the entire test file with imports, suitable for pytest."\n  ],\n  "allow_join": false,\n  "allow_cte": false,\n  "allow_json": false,\n  "allow_helper": false,\n  "required_python_signatures": [],\n  "required_python_calls": [\n    "pytest.mark.parametrize",\n    "pytest.approx",\n    "pytest.raises"\n  ],\n  "required_sql_identifiers": [],\n  "required_sql_clauses": [],\n  "required_sql_bound_ids": [],\n  "required_literals": [\n    "2",\n    "3",\n    "5",\n    "-4",\n    "1",\n    "-3",\n    "1.25",\n    "2.5",\n    "3.75",\n    "\'3\'",\n    "TypeError"\n  ],\n  "code_language": "python",\n  "python_shape": "pytest",\n  "expected_sql_statement_kind": null,\n  "requested_item_count": null,\n  "requested_item_count_explicit": false,\n  "checklist_new_only": false,\n  "checklist_scope": null,\n  "visible_text": "https://fixture.example.test/python/pytest4k Python practice - Synthetic isolated task Написать pytest тесты для существующей calculator.add(a, b). Импортировать функцию из calculator. НЕ определять её заново. Использовать pytest.mark.parametrize и проверить результаты: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. Для float использовать pytest.approx. Дать весь файл тестов с импортами, пригодный для pytest. Дополнительное условие ниже: add(\'3\', 2) должен вызвать TypeError: отдельный тест pytest.raises. Python editor (empty)",\n  "findings": [\n    {\n      "claim": "The task requires a complete pytest test file for calculator.add(a, b), importing the function rather than redefining it, using pytest.mark.parametrize for the listed cases, pytest.approx for float comparison, and a separate pytest.raises test for TypeError.",\n      "evidence": "Написать pytest тесты для существующей calculator.add(a, b). Импортировать функцию из calculator. НЕ определять её заново. Использовать pytest.mark.parametrize и проверить результаты: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. Для float использовать pytest.approx. Дать весь файл тестов с импортами, пригодный для pytest. Дополнительное условие ниже: add(\'3\', 2) должен вызвать TypeError: отдельный тест pytest.raises.",\n      "kind": "requirement"\n   , "supersedes": null}\n  ],\n  "sources": [\n    {\n      "text": "Написать pytest тесты для существующей calculator.add(a, b). Импортировать функцию из calculator. НЕ определять её заново. Использовать pytest.mark.parametrize и проверить результаты: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. Для float использовать pytest.approx. Дать весь файл тестов с импортами, пригодный для pytest. Дополнительное условие ниже: add(\'3\', 2) должен вызвать TypeError: отдельный тест pytest.raises.",\n      "kind": "task_text"\n    , "supersedes": null}\n  ]\n}'
SAVED_PYTEST_REPAIR = "Импортировать функцию add из модуля calculator, не переопределяя её, затем параметризовать три числовых случая с отдельной проверкой float через pytest.approx и добавить отдельный тест на возбуждение TypeError при передаче строки.\n\n```python\nimport pytest  # Импортировать pytest для параметризации, approx и raises\nfrom calculator import add  # Импортировать существующую функцию add из calculator, не переопределяя её\n\n\n@pytest.mark.parametrize(  # Применить параметризацию к тесту\n    \"a, b, expected\",  # Задать имена параметров\n    [  # Перечислить проверяемые случаи\n        (2, 3, 5),  # Проверить add(2, 3) == 5\n        (-4, 1, -3),  # Проверить add(-4, 1) == -3\n        (1.25, 2.5, pytest.approx(3.75)),  # Проверить add(1.25, 2.5) == 3.75 через pytest.approx\n    ],  # Закрыть список случаев\n)  # Закрыть декоратор параметризации\ndef test_add(a, b, expected):  # Определить параметризованный тест\n    assert add(a, b) == expected  # Сравнить результат add с ожидаемым значением\n\n\ndef test_add_string_raises_type_error():  # Определить отдельный тест на TypeError\n    with pytest.raises(TypeError):  # Ожидать возбуждение TypeError\n        add('3', 2)  # Вызвать add со строкой и числом\n```"


def answer(code):
    return f"Проверим ограничения модели.\n\n```python\n{code}\n```"


@pytest.mark.parametrize("token", ["b'ABC'", 'b"ABC"', "B'ABC'"])
def test_bytes_tokens_satisfy_visible_and_stable_requirements(token):
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=answer("class Packet:\n    magic = b'ABC'"),
        python_shape="class",
        visible_literals=(token,),
        stable_requirements=(StableCoverageRequirement(stable_id="magic", literals=(token,)),),
    ))
    assert result.valid, result.issue_codes
    assert result.covered_stable_ids == ("magic",)


def test_string_containing_bytes_token_cannot_satisfy_bytes_requirements():
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=answer('class Packet:\n    magic = "b\'ABC\'"'),
        python_shape="class",
        visible_literals=("b'ABC'",),
        stable_requirements=(StableCoverageRequirement(stable_id="magic", literals=("b'ABC'",)),),
    ))
    assert "visible_literal_missing" in result.issue_codes
    assert "magic" not in result.covered_stable_ids


@pytest.mark.parametrize(
    "token,source,want",
    [
        ("'3'", "'3'", "'3'"),
        ('"3"', "'3'", "'3'"),
        ("''", "''", "''"),
        ('"a\\nb"', "'a\\nb'", "'a\\nb'"),
    ],
)
def test_explicit_string_tokens_keep_value_identity(token, source, want):
    grounded = ground_profile_requirements(
        shape="pytest",
        task_text=f"add({source}, 2) must raise TypeError",
        signatures=[],
        calls=["pytest.raises"],
        literals=[token, "2", "TypeError"],
    )
    assert grounded[2] == [want, "2"]
    assert want in profile_literals(tuple(profile_nodes(ast.parse(f"add({source}, 2)"))))
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=answer(f"def test_value():\n    assert add({source}, 2)"),
            python_shape="pytest",
            visible_literals=(token,),
            stable_requirements=(StableCoverageRequirement(stable_id="value", literals=(token,)),),
        )
    )
    assert result.valid, result.issue_codes
    assert result.covered_stable_ids == ("value",)


def test_number_does_not_satisfy_required_string_and_signed_decimals_stay_exact():
    facts = profile_literals(tuple(profile_nodes(ast.parse("add(3, -2.5)"))))
    assert "'3'" not in facts
    assert "-2.5" in facts and "2.5" not in facts
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=answer("def test_value():\n    assert add(3, 2)"),
            python_shape="pytest",
            visible_literals=("'3'",),
        )
    )
    assert "visible_literal_missing" in result.issue_codes


@pytest.mark.parametrize(
    "string_value,numeric", [("3", "3"), ("-2.5", "-2.5"), ("None", "None"), ("True", "True")]
)
def test_string_value_never_satisfies_a_numeric_or_reserved_constant(string_value, numeric):
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=answer(f"class BookingInput:\n    value = {string_value!r}"),
            python_shape="class",
            visible_literals=(numeric,),
        )
    )
    assert "visible_literal_missing" in result.issue_codes


@pytest.mark.parametrize("token", ["3", "None", "True"])
def test_constant_never_satisfies_its_same_name_quoted_string(token):
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=answer(f"class BookingInput:\n    value = {token}"),
            python_shape="class",
            visible_literals=(repr(token),),
        )
    )
    assert "visible_literal_missing" in result.issue_codes


def test_string_containing_quote_characters_does_not_satisfy_unquoted_value():
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=answer('class BookingInput:\n    value = "\'3\'"'),
        python_shape="class", visible_literals=("'3'",),
    ))
    assert "visible_literal_missing" in result.issue_codes


def test_explicit_quotes_naming_identifiers_are_still_grounded_out():
    assert (
        ground_profile_requirements(
            shape="class",
            task_text='Import "Field" from "pydantic"; model "User".',
            signatures=[],
            calls=[],
            literals=['"Field"', '"pydantic"', '"User"'],
        )[2]
        == []
    )


BAD = "from pydantic import BaseModel, Field\nclass BookingInput(BaseModel):\n    guest_name: str = Field(min_length=2, strip_whitespace=True)"
GOOD = "from pydantic import BaseModel, ConfigDict, Field\nclass BookingInput(BaseModel):\n    model_config = ConfigDict(str_strip_whitespace=True, extra='forbid')\n    guest_name: str = Field(min_length=2)"


@pytest.mark.parametrize(
    "code",
    [
        BAD,
        BAD.replace("BaseModel, Field", "BaseModel as Model, Field as F")
        .replace("(BaseModel)", "(Model)")
        .replace("= Field(", "= F("),
        "import pydantic as pd\nclass BookingInput(pd.BaseModel):\n    guest_name: str = pd.Field(strip_whitespace=True, min_length=2)",
    ],
)
def test_confirmed_pydantic_field_keyword_misuse_is_rejected(code):
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=answer(code),
            python_shape="class",
            visible_literals=("2",),
            stable_requirements=(
                StableCoverageRequirement(stable_id="field", python_calls=("Field",)),
            ),
        )
    )
    assert "python_framework_api_invalid" in result.issue_codes


@pytest.mark.parametrize(
    "code",
    [
        GOOD,
        "from typing import Annotated\nfrom pydantic import BaseModel, StringConstraints\nclass BookingInput(BaseModel):\n    guest_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=2)]",
        "from pydantic import BaseModel, Field, field_validator\nclass BookingInput(BaseModel):\n    guest_name: str = Field(min_length=2)\n    @field_validator('guest_name', mode='before')\n    @classmethod\n    def trim(cls, value):\n        return value.strip()",
        BAD.replace("strip_whitespace=True", "json_schema_extra={'strip_whitespace': True}"),
        "def Field(**kwargs):\n    return ''\nclass BookingInput:\n    guest_name = Field(strip_whitespace=True, min_length=2)",
        "from unrelated import BaseModel, Field\nclass BookingInput(BaseModel):\n    guest_name = Field(strip_whitespace=True, min_length=2)",
        BAD.replace("class BookingInput", "Field = custom_field\nclass BookingInput"),
        BAD.replace("    guest_name", "    Field = custom_field\n    guest_name"),
        BAD.replace(
            "class BookingInput(BaseModel):",
            "BaseModel = custom_model\nclass BookingInput(BaseModel):",
        ),
        "import pydantic as pd\npd.BaseModel = custom_model\nclass BookingInput(pd.BaseModel):\n    guest_name = pd.Field(strip_whitespace=True, min_length=2)",
        "from pydantic import BaseModel, Field\nclass BookingInput(BaseModel):\n    def local(self, Field):\n        return Field(strip_whitespace=True, min_length=2)",
        "from pydantic import BaseModel, Field\nclass BookingInput(BaseModel):\n    class Unrelated:\n        guest_name = Field(strip_whitespace=True, min_length=2)",
    ],
)
def test_valid_trimming_metadata_custom_and_conservatively_masked_bindings_are_allowed(code):
    result = validate_screen_answer(
        ScreenAnswerValidationInput(
            answer=answer(code),
            python_shape="class",
            visible_literals=("2",),
        )
    )
    assert result.valid, result.issue_codes


async def run_replay(observation, candidates):
    replies = iter([observation, *candidates])
    phases = []

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        try:
            return next(replies)
        except StopIteration:
            pytest.fail(f"Unexpected additional provider phase: {phases}")

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.",
        context="",
        prior_solution_summary=None,
        task_action="new",
        task_state=None,
        provider="openai",
        model="test/no-network",
        max_tokens=2000,
        reasoning=None,
        now_ms=1000,
        complete=complete,
    )
    return result, phases


async def test_saved_pytest_observation_and_last_repair_deliver_without_futile_repair():
    # Saved synthetic provider output is parsed as data, never imported/executed.
    result, phases = await run_replay(SAVED_PYTEST_OBSERVATION, [SAVED_PYTEST_REPAIR])
    expected = PRESENTED_COMMENT_LAYOUT["saved_pytest_repair"]
    assert result.answer == expected
    assert_presented_code_equivalent(SAVED_PYTEST_REPAIR, expected, result.answer)
    assert phases == ["observation", "answer"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.python_shape.value == "pytest"
    assert state.requirements.required_literals == (
        "2",
        "3",
        "5",
        "-4",
        "1",
        "-3",
        "1.25",
        "2.5",
        "3.75",
        "'3'",
    )
    assert state.requirements.required_python_calls == (
        "pytest.mark.parametrize",
        "pytest.approx",
        "pytest.raises",
    )


async def test_invalid_field_api_uses_existing_repair_without_candidate_log_leak(caplog):
    payload = json.loads(_observation("class"))
    payload.update(
        objective="Написать Pydantic модель BookingInput",
        required_literals=["2"],
        required_python_calls=["Field"],
        visible_text="Pydantic модель BookingInput, min_length=2",
    )
    result, phases = await run_replay(json.dumps(payload), [answer(BAD), answer(GOOD)])
    assert result.answer == answer(GOOD)
    assert phases == ["observation", "answer", "repair"]
    assert BAD not in caplog.text and "data:image" not in caplog.text
