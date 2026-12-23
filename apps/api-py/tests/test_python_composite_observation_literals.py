"""Closed composite observation regressions; candidate code is only parsed."""
import json

import pytest

from app.services.python_screen_profiles import ground_profile_requirements
from app.services.screen_answer_validator import ScreenAnswerValidationInput, validate_screen_answer
from app.services.screen_task_pipeline import run_screen_task_pipeline
from app.services.screen_task_state import deserialize_screen_task_state

SAVED_OBSERVATION = "{\n  \"task_kind\": \"code\",\n  \"response_kind\": \"code_solution\",\n  \"correction_mode\": \"refine\",\n  \"objective\": \"Write a complete pytest test file for the existing calculator.add(a, b) function, importing it rather than redefining it, using pytest.mark.parametrize for the specified cases, pytest.approx for float comparison, and a separate pytest.raises test for TypeError.\",\n  \"public_contract\": [\n    \"The delivered file must be a complete pytest test file with imports.\",\n    \"The test file must import the existing add function from calculator.\",\n    \"The test file must not define or reimplement add.\",\n    \"The test file must use pytest.mark.parametrize to check the listed results.\",\n    \"Float comparison must use pytest.approx.\",\n    \"A separate pytest.raises test must verify that add('3', 2) raises TypeError.\"\n  ],\n  \"constraints\": [\n    \"Do not define the calculator.add function again.\",\n    \"Use pytest.mark.parametrize for the listed cases.\",\n    \"Use pytest.approx for float comparison.\",\n    \"Provide the entire test file with imports, suitable for pytest.\"\n  ],\n  \"allow_join\": false,\n  \"allow_cte\": false,\n  \"allow_json\": false,\n  \"allow_helper\": false,\n  \"required_python_signatures\": [],\n  \"required_python_calls\": [\n    \"pytest.mark.parametrize\",\n    \"pytest.approx\",\n    \"pytest.raises\"\n  ],\n  \"required_sql_identifiers\": [],\n  \"required_sql_clauses\": [],\n  \"required_sql_bound_ids\": [],\n  \"required_literals\": [\n    \"add(2, 3) == 5\",\n    \"add(-4, 1) == -3\",\n    \"add(1.25, 2.5) == 3.75\",\n    \"add('3', 2)\",\n    \"TypeError\"\n  ],\n  \"code_language\": \"python\",\n  \"python_shape\": \"pytest\",\n  \"expected_sql_statement_kind\": null,\n  \"requested_item_count\": null,\n  \"requested_item_count_explicit\": false,\n  \"checklist_new_only\": false,\n  \"checklist_scope\": null,\n  \"visible_text\": \"https://fixture.example.test/python/pytest4k Python practice - Synthetic isolated task Написать pytest тесты для существующей calculator.add(a, b). Импортировать функцию из calculator. НЕ определять её заново. Использовать pytest.mark.parametrize и проверить результаты: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. Для float использовать pytest.approx. Дать весь файл тестов с импортами, пригодный для pytest. Дополнительное условие ниже: add('3', 2) должен вызвать TypeError: отдельный тест pytest.raises. Python editor (empty)\",\n  \"findings\": [\n    {\n      \"claim\": \"The task requires a complete pytest test file for calculator.add(a, b), importing the function rather than redefining it, using pytest.mark.parametrize for the listed cases, pytest.approx for float comparison, and a separate pytest.raises test for TypeError.\",\n      \"evidence\": \"Написать pytest тесты для существующей calculator.add(a, b). Импортировать функцию из calculator. НЕ определять её заново. Использовать pytest.mark.parametrize и проверить результаты: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. Для float использовать pytest.approx. Дать весь файл тестов с импортами, пригодный для pytest. Дополнительное условие ниже: add('3', 2) должен вызвать TypeError: отдельный тест pytest.raises.\",\n      \"kind\": \"requirement\"\n   , \"supersedes\": null}\n  ],\n  \"sources\": [\n    {\n      \"text\": \"Написать pytest тесты для существующей calculator.add(a, b). Импортировать функцию из calculator. НЕ определять её заново. Использовать pytest.mark.parametrize и проверить результаты: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. Для float использовать pytest.approx. Дать весь файл тестов с импортами, пригодный для pytest. Дополнительное условие ниже: add('3', 2) должен вызвать TypeError: отдельный тест pytest.raises.\",\n      \"kind\": \"task_text\"\n    , \"supersedes\": null}\n  ]\n}"
SAVED_ANSWER = "Импортировать существующую функцию add из модуля calculator, параметризовать проверки для указанных целых и вещественного случаев с pytest.approx и отдельно проверить ожидаемое исключение TypeError при строковом аргументе.\n\n```python\nimport pytest\n# Подключить pytest для параметризации и проверки исключений.\nfrom calculator import add\n# Импортировать существующую функцию add из модуля calculator.\n\n@pytest.mark.parametrize(\"a, b, expected\", [(2, 3, 5), (-4, 1, -3), (1.25, 2.5, pytest.approx(3.75))])\n# Задать параметры проверок, для float использовать pytest.approx.\ndef test_add(a, b, expected):\n    # Определить параметризованный тест сложения.\n    assert add(a, b) == expected\n    # Проверить результат вызова add для текущих аргументов.\n\ndef test_add_type_error():\n    # Определить отдельный тест ожидаемого исключения TypeError.\n    with pytest.raises(TypeError):\n        # Ожидать TypeError при вызове со строковым аргументом.\n        add('3', 2)\n        # Вызвать add со строкой и числом.\n```"
EXPECTED = {"2", "3", "5", "-4", "1", "-3", "1.25", "2.5", "3.75", "'3'"}


async def run_replay(observation: str, candidates: list[str]):
    replies = iter([observation, *candidates])
    phases = []

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        try:
            return next(replies)
        except StopIteration:
            pytest.fail(f"Unexpected additional provider phase: {phases}")

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="test/no-network",
        max_tokens=2000, reasoning=None, now_ms=1000, complete=complete,
    )
    return result, phases


def grounded(value: str, task: str) -> list[str]:
    return ground_profile_requirements(
        shape="pytest", task_text=task, signatures=[], calls=[], literals=[value]
    )[2]


def test_displayed_comparison_and_call_examples_expand_to_literal_facts():
    task = "Import add from calculator. Use pytest.mark.parametrize: add(2, 3) == 5; add(-4, 1) == -3; add(1.25, 2.5) == 3.75. add('3', 2) must raise TypeError."
    values = ground_profile_requirements(
        shape="pytest", task_text=task, signatures=[], calls=[],
        literals=["add(2, 3) == 5", "add(-4, 1) == -3",
                  "add(1.25, 2.5) == 3.75", "add('3', 2)"],
    )[2]
    assert set(values) == EXPECTED


async def test_exact_closed_observation_and_correct_last_answer_need_no_repair():
    result, phases = await run_replay(SAVED_OBSERVATION, [SAVED_ANSWER])
    assert result.answer == SAVED_ANSWER
    assert phases == ["observation", "answer"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert set(state.requirements.required_literals) == EXPECTED
    assert state.requirements.required_python_calls == (
        "pytest.mark.parametrize", "pytest.approx", "pytest.raises",
    )


@pytest.mark.parametrize("example,task,want", [
    ("add(2,3)==5", "Verify add ( 2 , 3 ) == 5.", {"2", "3", "5"}),
    ("add(-2.5,+1.25)==-1.25", "add(-2.5,+1.25)==-1.25", {"-2.5", "1.25", "-1.25"}),
    ("add(b'ABC',2)", "add(b'ABC',2)", {"b'ABC'", "2"}),
    ("add('a b',2)", "add('a b',2)", {"'a b'", "2"}),
    ("add('3',2)", 'add("3",2)', {"'3'", "2"}),
    ("add(2,3)==5", "'input' then verify add(2,3)==5 with 'result'.", {"2", "3", "5"}),
    ("add(2,3)==5", "Don't change it: verify add(2,3)==5; it's required.", {"2", "3", "5"}),
])
def test_displayed_facts_preserve_whitespace_signed_and_bytes_identity(example, task, want):
    assert set(grounded(example, task)) == want


@pytest.mark.parametrize("example,task", [
    ("add(2,3)==5", "Verify multiply(2,3)==6."),
    ("add(2,)", "Verify add(2,3)."),
    ("add(", "Verify add(."),
    ("2 + 3", "Verify 2 + 3."),
    ("add('a b',2)", "Verify add('ab',2)."),
    ("add(2,3)==5", "Verify add(2,3)==5.0."),
    ("add(2,3)==5", "Verify add(2,3)==5.e2."),
    ("add(2,3)==5", "Verify add(2,3)==5.E-2."),
    ("add(2,3)==5", "Use string 'add (2, 3) == 5'."),
    ("add(2,3)==5", "Use string 'prefix add(2,3)==5 suffix'."),
    ("add('3',2)", 'Use string \'prefix add("3",2) suffix\'.'),
    ("add('3',2)", "Use string 'prefix add('3',2) suffix'."),
    ("add(2,3)==5", r"Use string 'prefix \'quoted\' add(2,3)==5 suffix'."),
    ("add(2,3)==5", "Use raw string r'prefix add(2,3)==5 suffix'."),
    ("add(2,3)==5", 'Use raw bytes br"prefix add(2,3)==5 suffix".'),
    ("add(" + "1," * 260 + "2)", "add(" + "1," * 260 + "2)"),
    ("add(" + "1," * 70 + "2)", "add(" + "1," * 70 + "2)"),
])
def test_unsupported_unrelated_or_over_budget_examples_keep_legacy_handling(example, task):
    assert grounded(example, task) == [example]


def test_explicit_quoted_call_remains_string():
    assert grounded("'add(2,3)'", "Use string 'add(2,3)'.") == ["'add(2,3)'"]


def test_legacy_unquoted_call_token_for_displayed_string_remains_string():
    assert grounded("add(2,3)==5", "Use string 'add(2,3)==5'.") == ["add(2,3)==5"]


def test_mixed_quoted_value_and_code_keep_whole_string_requirement():
    values = grounded("add(2,3)==5", "Use string 'add(2,3)==5'; verify add(2,3)==5.")
    assert values == ["add(2,3)==5"]


def test_mixed_quoted_value_cannot_be_satisfied_by_numeric_constants_only():
    values = grounded("add(2,3)==5", "Use string 'add(2,3)==5'; verify add(2,3)==5.")
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer="Проверим результат.\n\n```python\ndef test_add():\n    assert add(2, 3) == 5\n```",
        python_shape="pytest", visible_literals=tuple(values),
    ))
    assert "visible_literal_missing" in result.issue_codes


@pytest.mark.parametrize("quote", ['"', "'"])
def test_triple_quoted_region_with_interior_delimiter_stays_data(quote):
    task = f"Use string {quote * 3}prefix {quote} word add(2,3)==5 suffix{quote * 3}."
    assert grounded("add(2,3)==5", task) == ["add(2,3)==5"]


@pytest.mark.parametrize("quote", ['"', "'"])
def test_real_code_after_triple_quoted_region_still_expands(quote):
    task = f"Use string {quote * 3}prefix {quote} word add(2,3)==5 suffix{quote * 3}."
    assert grounded("add(2,3)==5", task + " Verify add(2,3)==5.") == ["2", "3", "5"]


@pytest.mark.parametrize("code", [
    "def test_add():\n    assert add(2, 3) == 6",
    "def test_add():\n    assert add(2, 3)",
    "def test_add():\n    assert add('2', '3') == '5'",
    "def test_add():\n    assert add('add(2,3)==5')",
])
def test_wrong_missing_or_stringified_numeric_facts_fail(code):
    values = grounded("add(2,3)==5", "Verify add(2,3)==5.")
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=f"Проверим результат.\n\n```python\n{code}\n```",
        python_shape="pytest", visible_literals=tuple(values),
    ))
    assert "visible_literal_missing" in result.issue_codes


def test_closed_observation_is_exact_composite_category_reproduction():
    assert json.loads(SAVED_OBSERVATION)["required_literals"] == [
        "add(2, 3) == 5", "add(-4, 1) == -3", "add(1.25, 2.5) == 3.75",
        "add('3', 2)", "TypeError",
    ]
