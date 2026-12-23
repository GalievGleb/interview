"""Public delivery replay and conservative source-only admission controls."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from app.services import python_screen_profiles as profiles
from app.services import screen_task_pipeline as pipeline
from app.services.screen_answer_validator import validate_screen_answer
from app.services.screen_task_state import deserialize_screen_task_state

_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "screen_python_delivery_route_replay.json")
    .read_text(encoding="utf-8")
)

_QUALIFIED_NON_DELIVERY = [
    "Write an explanation of this class.",
    "Write a description of the tests.",
    "Write a review of this Python module.",
    "Write pytest tests for the user's class. No code, only theory.",
    "Write pytest tests for the user's class. Do not implement them.",
    "Write pytest tests for the user class. No code, only theory.",
    "Write pytest tests for the user class. Do not implement them.",
    "Write pytest tests for the user’s class. Do not implement them.",
    "Write pytest tests for the users' class. Do not implement them.",
    "'Write pytest tests for the user's class.'",
    "'The user's task:\nWrite pytest tests.'",
    "'The user's task:\nWrite pytest tests.",
    "'Write pytest tests",
    '"Write pytest tests"',
    '"Write pytest tests',
    "‘Write pytest tests’",
    "‘Write pytest tests",
    "```\nWrite pytest tests for the user's class.\n```",
    "```\nWrite pytest tests for the user's class.",
    "Написать тесты не нужно; объясни подход.",
    "Write pytest tests for calculator.add(a,b) is not required; explain the approach.",
    "Написать тесты для calculator.add(a,b) не требуется; объясни подход.",
    "Write pytest tests for existing calculator.add(a,b) are not needed; explain the approach.",
    "Write a class in theory only.",
    "Write pytest tests is not required; explain the approach.",
    "Write pytest tests as an example only.",
    "Write a class for discussion, without implementing it.",
    "Write pytest tests. Only explain how; do not implement them.",
    "Do not call other.helper() or\nwrite pytest tests.",
    "Не вызывать other.helper() или\nнаписать pytest тесты.",
    'Explain the instruction "Write pytest tests"; do not implement them.',
]

_UNRELATED_DELIVERY_CONSTRAINTS = [
    "Write a class and explain it.",
    "Write pytest tests and an explanation of the tests.",
    "Write pytest tests for the user's class.",
    "Write pytest tests for the user’s class.",
    "Write pytest tests for the users' class.",
    "Write pytest tests for calculator.add(a,b), where external network access is not required.",
    "Написать тесты для calculator.add(a,b), где доступ к внешней сети не требуется.",
    "Write pytest tests for existing calculator.add(a,b) where external network access is not needed.",
    "Write pytest tests for calculator.add(a,b). External network access is not required.",
    "Write pytest tests for calculator.add(a,b). Do not implement the model under test.",
]


async def test_public_writing_request_delivers_unchanged_captured_module_without_repair():
    # Missing source route admission delivers analysis; missing scalar grounding repairs.
    phases, schemas = [], []

    async def complete(messages, *args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        schema = kwargs["response_format"]["json_schema"]["name"]
        schemas.append(schema)
        if phases[-1] == "observation":
            return _FIXTURE["raw_observation"]
        if schema == "screen_analysis":
            # Preserve raw reply in the fixture; only adapt digest IDs to the supplied image.
            prompt = str(messages)
            digest = re.search(r"f-([a-f0-9]{16})-1", prompt)
            assert digest is not None
            return _FIXTURE["raw_analysis"].replace("212265df6c3a4e30", digest[1])
        return _FIXTURE["raw_module"]

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    assert "```python" in result.answer
    assert phases == ["observation", "answer"]
    assert schemas[-1] == "screen_python_module"
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert set(state.requirements.required_literals) == {
        "2", "3", "5", "-4", "1", "-3", "1.25", "2.5", "3.75", "'3'",
    }
    observed = json.loads(_FIXTURE["raw_observation"])
    assert state.requirements.objective == observed["objective"]
    assert state.requirements.constraints == tuple(observed["constraints"])
    assert [entry.source.text for entry in state.source_ledger] == [
        item["text"] for item in observed["sources"]
    ]
    data = pipeline._validation_input(result.answer, state=state, latest_correction="")
    assert data.required_python_imported_calls == ("calculator.add",)
    assert validate_screen_answer(data).valid
    assert "def add(" not in result.answer
    assert "add('3', 2)" in result.answer
    assert "pytest.raises(TypeError)" in result.answer
    for old, wrong in [("1.25", "1.5"), ("'3'", "'4'")]:
        invalid = result.answer.replace(old, wrong)
        assert not validate_screen_answer(pipeline._validation_input(
            invalid, state=state, latest_correction="",
        )).valid


@pytest.mark.parametrize("text", [
    "Написать pytest тесты для существующей calculator.add(a, b).",
    "Дать весь файл тестов с импортами, пригодный для pytest.",
    "Напишите Pydantic v2 модель Request и объясните решение.",
    "Создать класс Request. Вернуть полный код с импортами.",
    "Реализовать класс Request на Python.",
    "Write pytest tests for calculator.add(a, b).",
    "Please write a complete test file with imports and explain the code.",
    "Implement a Python class Request.",
    "Create a Pydantic model Request.",
    "Return the complete Python module with imports.",
    "Write code and explain how it works.",
    "Напиши pytest тесты для calculator.add(a,b).",
    "Создай класс User на Pydantic.",
    "Реализуй класс User и объясни решение.",
    "Дай полный файл тестов с импортами.",
    "Верни код класса User.", "Предоставь полный Python модуль.",
    "Write pytest tests and explain the approach.",
    "Write a class with an example object and explain its behavior.",
    *_UNRELATED_DELIVERY_CONSTRAINTS,
])
def test_affirmative_delivered_module_commands(text):
    assert profiles.requires_python_module_delivery(text)


@pytest.mark.parametrize("text,expected", [
    ("Write pytest tests for the existing find_it(values) function from solution.", True),
    ("Напиши тесты для существующей find_it(values) из solution. Не реализуй find_it.", True),
    ("Write pytest tests. Do not write tests; implement find_it instead.", False),
    ("Write tests for find_it. No code, only theory.", False),
    ('The example says "Write pytest tests".', False),
    ("Implement find_it instead.", False),
])
def test_whole_request_test_delivery_respects_language_and_withdrawal(text, expected):
    assert profiles.requires_python_module_delivery(text, tests_only=True) is expected


@pytest.mark.parametrize("task_text", [
    "Implement find_it(values) using the sample tests.",
    "Write a function find_it(values) that passes the tests.",
    "Complete find_it(values) based on the existing pytest examples.",
    "Напиши функцию find_it(values), используя примеры тестов.",
    "Реализуй find_it(values) по готовым тестам.",
    "Implement find_it(values).",
])
def test_reference_tests_are_not_requested_test_module(task_text):
    # Skipping the first function subject incorrectly delivers its reference tests.
    assert not profiles.requires_python_module_delivery(task_text, tests_only=True)
    assert profiles.requires_python_function_delivery(task_text)


@pytest.mark.parametrize("task_text", [
    "Do not implement find_it(values) using the sample tests.",
    "Implement find_it(values) using the sample tests. Do not implement the function.",
    "Implement find_it(values) using the sample tests. Do not implement find_it.",
    "Implement find_it(values) using the sample tests. No code, only theory.",
    "Implement find_it(values) using the sample tests for discussion.",
    'The example says "Implement find_it(values) using the sample tests."',
    "```python\n# Implement find_it(values) using the sample tests.\n```",
    "Не реализуй find_it(values) по готовым тестам.",
    "Реализуй find_it(values) по готовым тестам. Не реализуй функцию.",
    "Реализуй find_it(values) по готовым тестам. Только анализ, без кода.",
    "Write a function find_it(values) is not required; explain the approach.",
    "Write a function find_it(values) using sample tests is not required.",
    "Напиши функцию find_it(values) не требуется; объясни подход.",
    pytest.param("Implement find_it(values). " + "x" * 400_001, id="oversized-function-task_text"),
])
def test_reference_test_function_requests_keep_whole_request_guards(task_text):
    assert not profiles.requires_python_module_delivery(task_text, tests_only=True)
    assert not profiles.requires_python_function_delivery(task_text)


@pytest.mark.parametrize("task_text", [
    "Implement find_it(values). Do not implement other.helper.",
    "Write pytest tests. Do not write tests; implement find_it instead.",
    "Return full Python code for pytest tests. Tests are not required; implement find_it.",
])
def test_unrelated_or_test_withdrawal_keeps_explicit_function_delivery(task_text):
    assert profiles.requires_python_function_delivery(task_text)
    assert not profiles.requires_python_module_delivery(task_text, tests_only=True)


@pytest.mark.parametrize("task_text,want_function", [
    ("Complete find_it(values) based on the existing pytest examples.", True),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete the function.", False),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete it.", False),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete find_it.", False),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete other.helper.", True),
])
def test_completion_function_and_pronoun_withdrawals_own_the_request(task_text, want_function):
    assert profiles.requires_python_function_delivery(task_text) is want_function
    assert not profiles.requires_python_module_delivery(task_text, tests_only=True)


@pytest.mark.parametrize("text,expected", [
    ("Return full Python code for pytest tests for find_it(values).", True),
    ("Return Python code containing pytest tests for find_it(values).", True),
    ("Return full Python code for pytest tests. Do not write tests; implement find_it instead.", False),
    ("Return full Python code for pytest tests. Only explain the approach.", False),
    ("Return Python code for pytest tests for find_it(values) is not required.", False),
    ('Return full Python code for "pytest tests".', False),
    ("Return full Python code for find_it with sample pytest tests as reference.", False),
    ("Return full Python code. The sample pytest tests already exist.", False),
])
def test_test_delivery_code_purpose_respects_request_boundaries(text, expected):
    assert profiles.requires_python_module_delivery(text, tests_only=True) is expected


@pytest.mark.parametrize("text", [
    "", "Python pytest class model", "Test existing calculator.add(a,b).",
    "Do not write pytest tests.", "Never implement a class.",
    "Do not\nwrite a complete test file.", "Не\nнаписать pytest тесты.",
    "Не нужно писать класс Request.", "Нельзя создавать модель Request.",
    "Explain how to write pytest tests.", "Discuss how to implement a class.",
    "Объясни, как написать pytest тесты.", "Теория: написать класс Request.",
    "Tell me why we should write tests.", "Should I write a class?",
    "Run the tests and report output.", "Find the defect in this class.",
    "Return the test results.", "Provide execution output for this class.",
    "Вернуть результат выполнения тестов.",
    "Верни результат выполнения кода класса User.",
    "Дай вывод выполнения pytest тестов.",
    "Предоставь результат выполнения класса User.",
    "Give a checklist of how to write tests.",
    "Show examples of code.", "Show an example of how to write tests.",
    'The example says "Write a complete test file".',
    "Example: Write pytest tests.", "Code example: Write a class.",
    "```python\n# Write a complete test file\n```",
    "`Write pytest tests`", "'Написать pytest тесты'",
    "Write pytest tests. No code, only theory.",
    "Написать тесты. Только анализ, без кода.",
    "Write pytest tests. Do not write code.",
    "Write a class. Don't write code.",
    "Написать тесты. Не писать код.",
    pytest.param("x" * 400_001, id="oversized-source"),
])
def test_non_delivery_intent_stays_conservative(text):
    assert not profiles.requires_python_module_delivery(text)


@pytest.mark.parametrize("text", _QUALIFIED_NON_DELIVERY)
def test_complete_request_qualifications_and_carried_negation_block_delivery(text):
    assert not profiles.requires_python_module_delivery(text)


@pytest.mark.parametrize("correction", _QUALIFIED_NON_DELIVERY)
async def test_pipeline_latest_qualified_correction_preserves_analysis(correction):
    phases, schemas = [], []

    async def complete(messages, *args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        schema = kwargs["response_format"]["json_schema"]["name"]
        schemas.append(schema)
        if phases[-1] == "observation":
            return _FIXTURE["raw_observation"]
        if schema == "screen_analysis":
            digest = re.search(r"f-([a-f0-9]{16})-1", str(messages))
            assert digest is not None
            return _FIXTURE["raw_analysis"].replace("212265df6c3a4e30", digest[1])
        return _FIXTURE["raw_module"]

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction=correction, context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )


    assert "```python" not in result.answer
    assert phases == ["observation", "answer"]
    assert schemas[-1] == "screen_analysis"
    assert deserialize_screen_task_state(result.serialized_task_state).response_kind.value == (
        "analysis_findings"
    )


@pytest.mark.parametrize("correction", _UNRELATED_DELIVERY_CONSTRAINTS)
async def test_pipeline_delivers_imported_tests_despite_unrelated_constraints(correction):
    phases, schemas = [], []

    async def complete(messages, *args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        schemas.append(kwargs["response_format"]["json_schema"]["name"])
        if phases[-1] == "observation":
            return _FIXTURE["raw_observation"]
        if schemas[-1] == "screen_analysis":
            digest = re.search(r"f-([a-f0-9]{16})-1", str(messages))
            assert digest is not None
            return _FIXTURE["raw_analysis"].replace("212265df6c3a4e30", digest[1])
        return _FIXTURE["raw_module"]

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction=correction, context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    assert "```python" in result.answer
    assert phases == ["observation", "answer"]
    assert schemas[-1] == "screen_python_module"
    state = deserialize_screen_task_state(result.serialized_task_state)
    data = pipeline._validation_input(result.answer, state=state, latest_correction=correction)
    assert data.required_python_imported_calls == ("calculator.add",)
    assert validate_screen_answer(data).valid
    assert "def add(" not in result.answer


def _observation(text="Write pytest tests.", **changes):
    value = json.loads(_FIXTURE["raw_observation"])
    value.update(
        objective="Current task", public_contract=[], constraints=[],
        required_python_calls=[], required_python_signatures=[], required_literals=[],
        sources=[{"kind": "task_text", "text": text, "supersedes": None}],
    )
    value.update(changes)
    return value


async def _extract(value, latest_correction=""):
    async def complete(*args, **kwargs):
        return json.dumps(value, ensure_ascii=False)

    return await pipeline._extract_observation(
        image="data:image/png;base64,cHVibGlj", state=None,
        latest_correction=latest_correction, context="Write an old Python module.",
        provider="openai", model="fixture/model", reasoning=None, complete=complete,
    )


@pytest.mark.parametrize("correction,want", [
    ("", "code_solution"), ("  ", "code_solution"),
    ("Explain only the theory; do not write code.", "analysis_findings"),
    ("Только анализ, без кода.", "analysis_findings"),
    ("What is a class?", "analysis_findings"),
])
async def test_latest_current_task_correction_owns_intent(correction, want):
    observed = await _extract(_observation(), correction)
    assert observed.response_kind.value == want
    assert pipeline._new_state(observed, now_ms=1000).response_kind.value == want


@pytest.mark.parametrize("kind", ["code", "schema", "example"])
async def test_non_task_sources_and_derived_metadata_do_not_promote(kind):
    value = _observation("Current requirements are unknown.")
    value.update(
        objective="Write pytest tests.", public_contract=["Write a test file."],
        visible_text="Write pytest tests.",
        sources=[{"kind": kind, "text": "Write pytest tests.", "supersedes": None}],
    )
    observed = await _extract(value)
    assert observed.response_kind.value == "analysis_findings"


@pytest.mark.parametrize("changes", [
    {"task_kind": "analysis"}, {"task_kind": "other"},
    {"task_kind": "list"}, {"python_shape": "function"},
    {"python_shape": "script"},
    {"code_language": "sql", "python_shape": None, "expected_sql_statement_kind": "select"},
])
async def test_no_profile_language_or_task_kind_inference(changes):
    observed = await _extract(_observation(**changes))
    assert observed.response_kind.value == "analysis_findings"
    assert (observed.python_shape.value if observed.python_shape is not None else None) == (
        changes.get("python_shape", "pytest")
    )


@pytest.mark.parametrize("mode,text,changes", [
    ("analysis_findings", "Explain how to write pytest tests.", {}),
    ("direct_answer", "Run the tests and give execution output.", {}),
    ("execution_result", "Return the test results.", {}),
    ("execution_result", "Верни результат выполнения кода класса User.", {}),
    ("direct_answer", "Дай вывод выполнения pytest тестов.", {}),
    ("analysis_findings", "Предоставь результат выполнения класса User.", {}),
    ("checklist", "Give a checklist for this class.", {
        "checklist_scope": "technical", "requested_item_count": 2,
        "requested_item_count_explicit": True,
    }),
    ("analysis_findings", "Find the defect in this class.", {
        "task_kind": "find_defect", "findings": [{"kind": "defect",
        "claim": "Request drops the field", "evidence": "Request drops the field",
        "supersedes": None}],
    }),
])
async def test_preserved_response_modes_reach_real_state(mode, text, changes):
    observed = await _extract(_observation(text, response_kind=mode, **changes))
    assert pipeline._new_state(observed, now_ms=1000).response_kind.value == mode


@pytest.mark.parametrize("changes", [
    {"requested_item_count": "1"}, {"requested_item_count": 21},
    {"python_shape": "CLASS"}, {"objective": "x" * 2000},
    {"required_literals": ["x" * 5000]}, {"constraints": [""]},
])
async def test_strict_malformed_observation_is_not_rescued_by_delivery(changes):
    with pytest.raises(pipeline.ScreenTaskPipelineError) as exc:
        await _extract(_observation(**changes))
    assert exc.value.code == "invalid_screen_observation"


@pytest.mark.parametrize("mode", ["analysis_findings", "checklist"])
async def test_complete_class_wrong_response_promotes_before_metadata_checked(mode):
    fixture = json.loads((Path(__file__).parent / "fixtures" /
                          "screen_python_observation_metadata_replay.json")
                         .read_text(encoding="utf-8"))
    value = json.loads(fixture["raw_observation"])
    value.update(response_kind=mode, requested_item_count_explicit=True,
                 checklist_new_only=True)
    phases = []

    async def complete(*args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        return json.dumps(value) if phases[-1] == "observation" else fixture["module_answer"]

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    assert phases == ["observation", "answer"]
    assert "class DeliveryRequest" in result.answer
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.requested_item_count is None
    assert not state.requirements.requested_item_count_explicit
    assert not state.requirements.checklist_new_only
    assert state.requirements.checklist_scope is None


@pytest.mark.parametrize("value,text,want", [
    ("2, 3", "add(2, 3) == 5", ["2", "3"]),
    ("-4, 1", "add( -4 , 1 )", ["-4", "1"]),
    ("1.25, 2.5", "add(1.25, 2.5)", ["1.25", "2.5"]),
    ("'3', 2", 'add("3", 2)', ["'3'", "2"]),
    ("b'x', +2, False, None", "f(b'x', +2, False, None)",
     ["2", "False", "None", "b'x'"]),
    ("'a,b', 2", "f('a,b', 2)", ["'a,b'", "2"]),
    ("'2, 3'", "Return '2, 3'", None),
    ("2, 3", "Return '2, 3'", None),
    ("2, 3", "Return \"2, 3\"; add(2, 3)", None),
    ("'3', 2", "Return \"'3', 2\"", None),
    ("2, 3", "No displayed syntax", None),
    ("2, value", "f(2, value)", None),
    ("2, (3, 4)", "f(2, (3, 4))", None),
    ("2, [3]", "f(2, [3])", None),
    ("2, call(3)", "f(2, call(3))", None),
    ("2, 3 + 4", "f(2, 3 + 4)", None),
    ("2,", "f(2,)", None),
    ("2, 3", "f(2, 3.5)", None),
    ("1," * 70 + "2", "f(" + "1," * 70 + "2)", None),
    ("'" + "a" * 510 + "', 2", "f('" + "a" * 510 + "', 2)", None),
])
def test_only_displayed_flat_scalar_argument_fragments_expand(value, text, want):
    assert profiles._displayed_example_literals(value, text) == want


def test_genuine_comma_string_remains_required_by_real_validator():
    signatures, calls, literals = profiles.ground_profile_requirements(
        shape="pytest", task_text="Return the string '2, 3'.", signatures=[],
        calls=[], literals=["'2, 3'"],
    )
    assert (signatures, calls, literals) == ([], [], ["'2, 3'"])
    value = _observation("Return the string '2, 3'.", response_kind="code_solution",
                         required_literals=["'2, 3'"])
    observed = pipeline._ScreenObservation.model_validate_json(json.dumps(value), strict=True)
    state = pipeline._new_state(observed.checked(), now_ms=1000)
    answer = "```python\nimport pytest\n# Import test tooling.\ndef test_value():\n    # Check the literal.\n    assert '2, 3' == '2, 3'\n```"
    assert validate_screen_answer(pipeline._validation_input(
        answer, state=state, latest_correction="",
    )).valid
    assert not validate_screen_answer(pipeline._validation_input(
        answer.replace("'2, 3'", "(2, 3)"), state=state, latest_correction="",
    )).valid
