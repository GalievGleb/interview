"""Static public pytest replay: an existing subject is imported, never replaced."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from app.services import screen_task_pipeline as pipeline
from app.services.python_screen_profiles import (
    ground_profile_requirements,
    infer_pytest_existing_subjects,
)
from app.services.screen_answer_validator import (
    MAX_COLLECTION_ITEMS,
    MAX_FRAGMENT_CHARS,
    ScreenAnswerIssueCode,
    ScreenAnswerValidationInput,
    StableCoverageRequirement,
    validate_screen_answer,
)
from app.services.screen_task_state import (
    ScreenSourceKind,
    deserialize_screen_task_state,
    serialize_screen_task_state,
)

_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "screen_pytest_existing_subject_replay.json")
    .read_text(encoding="utf-8")
)


async def _replay(
    first_answer: str, *, latest_correction: str = "",
    raw_observation: str = _FIXTURE["raw_observation"],
):
    phases = []

    async def complete(*args, **kwargs):
        phase = kwargs["screen_workload_phase"]
        phases.append(phase)
        if phase == "observation":
            return raw_observation
        if phase == "answer":
            return first_answer
        return _FIXTURE["first_answer"]

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction=latest_correction, context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    return result, phases


async def test_correct_public_imported_tests_complete_without_repair():
    result, phases = await _replay(_FIXTURE["first_answer"])
    assert phases == ["observation", "answer"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_python_signatures == ()
    assert state.requirements.required_python_calls == (
        "pytest.mark.parametrize", "pytest.approx", "pytest.raises",
    )
    assert state.requirements.required_literals == (
        "2", "3", "5", "-4", "1", "-3", "1.25", "2.5", "3.75",
    )
    observed = json.loads(_FIXTURE["raw_observation"])
    assert state.requirements.objective == observed["objective"]
    assert state.requirements.constraints == tuple(observed["constraints"])
    assert state.source_ledger[0].source.text == observed["sources"][0]["text"]
    assert "add('3', 2) должен вызвать TypeError" in state.source_ledger[0].source.text
    assert validate_screen_answer(pipeline._validation_input(
        result.answer, state=state, latest_correction="",
    )).valid
    data = pipeline._validation_input(result.answer, state=state, latest_correction="")
    assert data.required_python_imported_calls == ("calculator.add",)
    assert [(item.stable_id, item.python_calls) for item in data.stable_requirements
            if item.stable_id.startswith("required-python-imported-call-")] == [
        ("required-python-imported-call-1", ("calculator.add",)),
    ]
    serialized = json.loads(result.serialized_task_state)
    assert "required_python_imported_calls" not in serialized["requirements"]
    assert serialized["requirements"]["public_contract"] == observed["public_contract"]


async def test_public_shadowing_repair_is_rejected_then_unchanged_first_answer_succeeds():
    result, phases = await _replay(_FIXTURE["last_shadowing_answer"])
    assert phases == ["observation", "answer", "repair"]
    correct = json.loads(_FIXTURE["first_answer"])
    assert result.answer == (
        f"{correct['explanation']}\n\n```python\n{correct['code'].strip()}\n```"
    )


async def test_affirmative_mixed_task_retains_definition_without_forcing_import():
    correction = "Define add(a,b) as part of the answer, and test it."
    result, phases = await _replay(_FIXTURE["last_shadowing_answer"], latest_correction=correction)
    assert phases == ["observation", "answer"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_python_signatures == ("def add(a, b):",)
    data = pipeline._validation_input(result.answer, state=state, latest_correction=correction)
    assert data.required_python_imported_calls == ()
    assert validate_screen_answer(data).valid


@pytest.mark.parametrize("text,want", [
    ("Test existing calculator.add(a, b).", ("calculator.add",)),
    ("Тесты существующей функции package.calculator.add(a, b).", ("package.calculator.add",)),
    ("Тесты существующей calculator add(a, b). Импортировать функцию из calculator.",
     ("calculator.add",)),
    ("Test existing function add(a, b). from calculator import add", ("calculator.add",)),
    ("Тесты существующей функции add(a, b). Импортировать add из calculator.",
     ("calculator.add",)),
    ("Test existing calculator add(a, b). Import the function from calculator.",
     ("calculator.add",)),
    ("Test existing calculator add(a, b).", ()),
    ("Test existing calculator add(a, b). Import function from other.", ()),
    ("Test existing calculator add(a, b). from calculator import subtract", ()),
    ("Test existing calculator add(a, b). Do not import function from calculator.", ()),
    ("Тесты существующей calculator add(a, b). Не импортировать функцию из calculator.", ()),
    ("Test existing add(a, b). from other import subtract", ()),
    ("Test existing add(a, b). from one import add; from two import add", ()),
    ("Test add(a,b). import pytest. Call calculator.add(a,b).", ()),
    ("Import function from calculator. Call add(a,b).", ()),
    ("Test existing calculator.add(a,b). Define add(a,b).", ()),
    ("Test existing calculator.add(a,b). Define other.add(a,b).", ("calculator.add",)),
    ("Test existing calculator.Add(a,b). Define add(a,b).", ("calculator.Add",)),
    ("Test existing calculator.add(a,b). Implement function calculator.add(a,b).", ()),
    ("Тесты существующей calculator.add(a,b). Реализовать функцию add(a,b).", ()),
    ("Test existing calculator.add(a,b). Do not define add(a,b).", ("calculator.add",)),
    ("Тесты существующей calculator.add(a,b). НЕ определять функцию add(a,b).",
     ("calculator.add",)),
    ("Test existing calculator.add(a,b). Never implement add(a,b).", ("calculator.add",)),
    ("Test existing class.add(a,b).", ()),
    ("Test existing calculator.add(a,b). Test existing other.subtract(a,b). "
     "Test existing calculator.add(a,b).", ("calculator.add", "other.subtract")),
])
def test_subject_recognition_needs_explicit_source_and_affirmative_import(text, want):
    assert infer_pytest_existing_subjects(text) == want


@pytest.mark.parametrize("instruction,want_subject", [
    ("", False),
    ("Do not define add(a, b).", False),
    ("НЕ определять функцию add(a, b).", False),
    ("Define add(a, b).", True),
    ("Реализовать функцию add(a, b).", True),
])
def test_grounding_preserves_delivered_tests_fixtures_helpers_and_mixed_definition(instruction, want_subject):
    signatures = ["def add(a, b):", "def test_add():", "def numbers():", "def helper(value):"]
    actual, calls, literals = ground_profile_requirements(
        shape="pytest",
        task_text=("Test existing calculator.add(a,b). Define test_add(). "
                   "Define fixture numbers(). Define helper(value). " + instruction),
        signatures=signatures, calls=["pytest.raises"], literals=["3", "'3'"],
    )
    assert actual == (signatures if want_subject else signatures[1:])
    assert calls == ["pytest.raises"]
    assert literals == ["3", "'3'"]


def _answer(code):
    return f"Проверить функцию.\n\n```python\n{code}\n```"


def _subject_input(code):
    return ScreenAnswerValidationInput(
        answer=_answer(code), python_shape="pytest",
        required_python_imported_calls=("calculator.add",),
        stable_requirements=(StableCoverageRequirement(
            stable_id="subject", python_calls=("calculator.add",),
        ),),
    )


@pytest.mark.parametrize("imports,call", [
    ("from calculator import add", "add"),
    ("from calculator import add as sum_values", "sum_values"),
    ("import calculator", "calculator.add"),
    ("import calculator as calc", "calc.add"),
    ("", "add"),
])
def test_canonical_subject_requires_real_import_and_unmasked_alias_call(imports, call):
    data = _subject_input(f"{imports}\ndef test_add():\n    assert {call}(2, 3) == 5")
    result = validate_screen_answer(data)
    if imports:
        assert result.valid, result.issue_codes
        assert result.covered_stable_ids == ("subject",)
    else:
        assert not result.valid
        assert ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED in result.issue_codes
        assert result.missing_stable_ids == ("subject",)


@pytest.mark.parametrize("mutation", [
    "def add(a,b):\n    return a+b\n",
    "add = lambda a,b: a+b\n",
    "def add(a,b):\n    pass\n",
    "from unittest.mock import Mock\nadd = Mock(return_value=5)\n",
    "def test_add(add):\n    assert add(2,3) == 5\n",
    "def test_add():\n    add = lambda a,b: a+b\n    assert add(2,3) == 5\n",
    "def test_add():\n    assert True\n",
])
def test_lexical_replacements_stubs_and_missing_calls_cannot_cover_subject(mutation):
    valid_code = "from calculator import add\ndef test_add():\n    assert add(2,3) == 5"
    data = _subject_input(valid_code)
    assert validate_screen_answer(data).valid
    if mutation.startswith("def test_add"):
        bad_code = "from calculator import add\n" + mutation
    else:
        bad_code = "from calculator import add\n" + mutation + valid_code.split("\n", 1)[1]
    result = validate_screen_answer(replace(data, answer=_answer(bad_code)))
    assert not result.valid
    assert ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED in result.issue_codes
    assert ScreenAnswerIssueCode.REQUIRED_COVERAGE_MISSING in result.issue_codes
    assert result.missing_stable_ids == ("subject",)


def test_module_attribute_assignment_masks_canonical_subject():
    code = "import calculator as calc\ndef test_add():\n    assert calc.add(2,3) == 5"
    data = _subject_input(code)
    assert validate_screen_answer(data).valid
    result = validate_screen_answer(replace(data, answer=_answer(
        "import calculator as calc\ncalc.add = lambda a,b: a+b\n" + code.split("\n", 1)[1],
    )))
    assert not result.valid
    assert result.missing_stable_ids == ("subject",)


@pytest.mark.parametrize("first_import,second_import,first_call,second_call", [
    ("from calculator import add as subject", "from other import subtract as subject",
     "subject", "subject"),
    ("import calculator as subject", "import other as subject",
     "subject.add", "subject.subtract"),
])
@pytest.mark.parametrize("masked_index", [0, 1])
async def test_required_subject_proofs_supply_scope_specific_canonical_coverage(
    first_import, second_import, first_call, second_call, masked_index,
):
    result, _ = await _replay(_FIXTURE["first_answer"])
    state = deserialize_screen_task_state(result.serialized_task_state)
    state = state.model_copy(update={
        "requirements": state.requirements.model_copy(update={
            "required_python_calls": (), "required_literals": (),
            "required_python_signatures": (),
        }),
        "source_ledger": (),
    })
    correction = "Test existing calculator.add(a,b). Test existing other.subtract(a,b)."
    code = (f"def test_add():\n    {first_import}\n    assert {first_call}(2,3) == 5\n"
            f"def test_subtract():\n    {second_import}\n    assert {second_call}(5,3) == 2")
    data = pipeline._validation_input(_answer(code), state=state, latest_correction=correction)
    assert data.required_python_imported_calls == ("calculator.add", "other.subtract")
    control = validate_screen_answer(data)
    assert control.valid, control.issue_codes
    assert control.covered_stable_ids == (
        "required-python-imported-call-1", "required-python-imported-call-2",
    )
    imports = (first_import, second_import)
    bad_code = code.replace(imports[masked_index], imports[masked_index] + "\n    subject = lambda *args: 5")
    rejected = validate_screen_answer(replace(data, answer=_answer(bad_code)))
    assert not rejected.valid
    assert rejected.issue_codes == (
        ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED, ScreenAnswerIssueCode.REQUIRED_COVERAGE_MISSING,
    )
    missing_id = f"required-python-imported-call-{masked_index + 1}"
    assert rejected.missing_stable_ids == (missing_id,)
    assert rejected.covered_stable_ids == (f"required-python-imported-call-{2 - masked_index}",)
    assert json.loads(pipeline._missing_repair_obligations(data, rejected.missing_stable_ids)) == {
        missing_id: {"signatures": [], "calls": [("calculator.add", "other.subtract")[masked_index]],
                     "identifiers": [], "sql_clauses": [], "literals": []},
    }


@pytest.mark.parametrize("values,issue", [
    (None, ScreenAnswerIssueCode.INPUT_TOO_LARGE),
    ("calculator.add", ScreenAnswerIssueCode.INPUT_TOO_LARGE),
    (["calculator.add"], ScreenAnswerIssueCode.INPUT_TOO_LARGE),
    ((1,), ScreenAnswerIssueCode.INPUT_TOO_LARGE),
    (("x." + "a" * MAX_FRAGMENT_CHARS,), ScreenAnswerIssueCode.INPUT_TOO_LARGE),
    (tuple(f"calculator.fn{i}" for i in range(MAX_COLLECTION_ITEMS + 1)),
     ScreenAnswerIssueCode.INPUT_TOO_LARGE),
    (("",), ScreenAnswerIssueCode.INVALID_INPUT),
    (("add",), ScreenAnswerIssueCode.INVALID_INPUT),
    (("calculator..add",), ScreenAnswerIssueCode.INVALID_INPUT),
    (("calculator.add()",), ScreenAnswerIssueCode.INVALID_INPUT),
    ((" calculator.add",), ScreenAnswerIssueCode.INVALID_INPUT),
    (("class.add",), ScreenAnswerIssueCode.INVALID_INPUT),
    (("calculator.add", "calculator.add"), ScreenAnswerIssueCode.INVALID_INPUT),
])
def test_private_field_bounds_and_canonical_identifiers_fail_closed(values, issue):
    data = _subject_input("from calculator import add\ndef test_add():\n    assert add(2,3) == 5")
    assert validate_screen_answer(data).valid
    result = validate_screen_answer(replace(data, required_python_imported_calls=values))
    assert not result.valid
    assert result.issue_codes == (issue,)


@pytest.mark.parametrize("language,shape,code,kind", [
    ("python", "class", "class Value:\n    pass", None),
    ("python", "function", "def add(a,b):\n    return a+b", None),
    ("python", "script", "value = 1", None),
    ("sql", "function", "SELECT 1", "select"),
])
def test_imported_subject_field_is_pytest_only(language, shape, code, kind):
    data = ScreenAnswerValidationInput(
        answer=f"Проверить результат.\n\n```{language}\n{code}\n```",
        python_shape=shape, code_language=language, expected_sql_statement_kind=kind,
        visible_public_signature="def add(a,b):" if language == "python" and shape == "function" else None,
    )
    control = validate_screen_answer(data)
    if shape == "script":
        assert control.issue_codes == (ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED,)
    else:
        assert control.valid, control.issue_codes
    result = validate_screen_answer(replace(data, required_python_imported_calls=("calculator.add",)))
    assert result.issue_codes == (ScreenAnswerIssueCode.INVALID_INPUT,)


async def test_private_subject_producer_uses_only_active_task_sources_and_latest_correction():
    result, _ = await _replay(_FIXTURE["first_answer"])
    state = deserialize_screen_task_state(result.serialized_task_state)
    base = pipeline._validation_input(result.answer, state=state, latest_correction="")
    assert base.required_python_imported_calls == ("calculator.add",)
    inactive = state.source_ledger[0].model_copy(update={
        "source": state.source_ledger[0].source.model_copy(update={"active": False}),
    })
    code_source = state.source_ledger[0].model_copy(update={
        "source": state.source_ledger[0].source.model_copy(update={"kind": ScreenSourceKind.CODE}),
    })
    for ledger in ((inactive,), (code_source,), ()):
        changed = state.model_copy(update={"source_ledger": ledger})
        data = pipeline._validation_input(result.answer, state=changed, latest_correction="")
        assert data.required_python_imported_calls == ()
        corrected = pipeline._validation_input(
            result.answer, state=changed,
            latest_correction="Test existing other.subtract(a,b). Do not define subtract(a,b).",
        )
        assert corrected.required_python_imported_calls == ("other.subtract",)
        assert not validate_screen_answer(corrected).valid
    mixed = pipeline._validation_input(
        result.answer, state=state, latest_correction="Define add(a,b).",
    )
    assert mixed.required_python_imported_calls == ()


@pytest.mark.parametrize("text", [
    "x" * 400_001,
    "Test existing calculator." + "a" * MAX_FRAGMENT_CHARS + "(a,b).",
    " ".join(f"Test existing calculator.fn{i}(a,b)." for i in range(MAX_COLLECTION_ITEMS + 1)),
], ids=["source-size", "target-size", "target-count"])
def test_source_recognition_bounds_do_not_silently_drop_subjects(text):
    with pytest.raises(ValueError, match="bounds"):
        infer_pytest_existing_subjects(text)


@pytest.mark.parametrize("source_kind,source_text,want", [
    ("task_text", "Test existing calculator.add(a,b).", []),
    ("code", "Test existing calculator.add(a,b).", ["def add(a, b):"]),
    ("task_text", "Write pytest tests.", ["def add(a, b):"]),
])
async def test_grounding_roles_ignore_code_and_objective_only_subjects(source_kind, source_text, want):
    value = json.loads(_FIXTURE["raw_observation"])
    value["sources"] = [{"kind": source_kind, "text": source_text, "supersedes": None}]

    async def complete(*args, **kwargs):
        return json.dumps(value, ensure_ascii=False)

    observation = await pipeline._extract_observation(
        image="data:image/png;base64,cHVibGlj", state=None, latest_correction="",
        context="", provider="openai", model="fixture/model", reasoning=None,
        complete=complete,
    )
    assert observation.required_python_signatures == want
    assert observation.required_python_calls == value["required_python_calls"]
    assert observation.required_literals == value["required_literals"]


def test_separate_subject_text_preserves_broad_literal_context_and_default_compatibility():
    kwargs = {
        "shape": "pytest", "task_text": "Test existing calculator.add(a,b). Value 'red'.",
        "signatures": ["def add(a, b):", "def test_add():"], "calls": ["pytest.raises"],
        "literals": ["'red'"],
    }
    assert ground_profile_requirements(**kwargs) == (
        ["def test_add():"], ["pytest.raises"], ["'red'"],
    )
    assert ground_profile_requirements(**kwargs, subject_text="Write pytest tests.") == (
        ["def add(a, b):", "def test_add():"], ["pytest.raises"], ["'red'"],
    )


@pytest.mark.parametrize("negative", [
    "Do not\ndefine add(a,b).",
    "Do not\r\n\tdefine add(a,b).",
    "Do not want to\ndefine add(a,b).",
    "Не\nопределять функцию add(a,b).",
    "Не следует\nопределять функцию add(a,b).",
    "Do not define helper()\nor define add(a,b).",
    "Do not define helper() or\ndefine add(a,b).",
    "Do not define helper()\nand define add(a,b).",
    "Не определять функцию helper()\nили определять функцию add(a,b).",
    "Не определять функцию helper() или\nопределять функцию add(a,b).",
    "Не определять функцию helper()\nи определять функцию add(a,b).",
    "Do not define other.helper() or define add(a,b).",
    "Do not define other.helper() or\ndefine add(a,b).",
    "Не определять функцию other.helper() или определять функцию add(a,b).",
    "Не определять функцию other.helper() или\nопределять функцию add(a,b).",
    "Do not define helper(1.25) or define add(a,b).",
])
async def test_wrapped_negation_keeps_imported_subject_proof_and_rejects_replacement(negative):
    task_text = "Test existing calculator.add(a,b). " + negative
    assert infer_pytest_existing_subjects(task_text) == ("calculator.add",)
    signatures, _, _ = ground_profile_requirements(
        shape="pytest", task_text=task_text,
        signatures=["def add(a,b):", "def test_add():"], calls=[], literals=[],
    )
    assert signatures == ["def test_add():"]
    result, phases = await _replay(_FIXTURE["last_shadowing_answer"], latest_correction=negative)
    assert phases == ["observation", "answer", "repair"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    data = pipeline._validation_input(result.answer, state=state, latest_correction=negative)
    assert data.required_python_imported_calls == ("calculator.add",)
    assert validate_screen_answer(data).valid


@pytest.mark.parametrize("instructions", [
    "Do not define add(a,b)\nDefine add(a,b).",
    "Не определять функцию add(a,b)\nОпределить функцию add(a,b).",
    "Do not define other.helper(). Define add(a,b).",
    "Не определять функцию other.helper(). Определить функцию add(a,b).",
])
def test_independently_affirmative_mixed_definition_after_negative_line_is_retained(instructions):
    task_text = "Test existing calculator.add(a,b). " + instructions
    assert infer_pytest_existing_subjects(task_text) == ()
    signatures, _, _ = ground_profile_requirements(
        shape="pytest", task_text=task_text,
        signatures=["def add(a,b):", "def test_add():"], calls=[], literals=[],
    )
    assert signatures == ["def add(a,b):", "def test_add():"]


async def test_inherited_replaced_source_preserves_new_mixed_definition_obligation():
    prior_value = json.loads(_FIXTURE["raw_observation"])
    prior_value.update(
        objective="Test existing calculator.add(a,b).", public_contract=[], constraints=[],
        required_python_calls=[], required_literals=[],
        sources=[{"kind": "task_text", "text": "Test existing calculator.add(a,b).",
                  "supersedes": None}],
    )
    prior_answer = json.dumps({"explanation": "Проверить функцию.", "code":
                              "from calculator import add\ndef test_add():\n    assert add(2,3) == 5"},
                             ensure_ascii=False)
    initial, initial_phases = await _replay(
        prior_answer, raw_observation=json.dumps(prior_value, ensure_ascii=False),
    )
    assert initial_phases == ["observation", "answer"]
    prior = deserialize_screen_task_state(initial.serialized_task_state)
    assert validate_screen_answer(pipeline._validation_input(
        _answer("from calculator import add\ndef test_add():\n    assert add(2,3) == 5"),
        state=prior, latest_correction="",
    )).valid
    superseded_id = prior.source_ledger[0].source.id
    source_text = "Test existing other.add(a,b). Define other.add(a,b)."
    value = json.loads(_FIXTURE["raw_observation"])
    value.update(
        python_shape=None, correction_mode="accumulate", objective=source_text,
        public_contract=["Define add(a,b) and test it."], constraints=[],
        required_python_calls=[], required_literals=[], visible_text=source_text,
        sources=[{"kind": "task_text", "text": source_text, "supersedes": superseded_id}],
    )
    missing_definition = json.dumps({"explanation": "Проверить функцию.", "code":
                                    "def test_add():\n    assert True"}, ensure_ascii=False)
    local_definition = json.dumps({"explanation": "Реализовать и проверить функцию.", "code":
                                  "def add(a, b):\n    return a+b\n"
                                  "def test_add():\n    assert add(2,3) == 5"}, ensure_ascii=False)
    phases = []

    async def complete(*args, **kwargs):
        phase = kwargs["screen_workload_phase"]
        phases.append(phase)
        if phase == "observation":
            return json.dumps(value, ensure_ascii=False)
        return missing_definition if phase == "answer" else local_definition

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cmVwbGFjZWQ=",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="continue", task_state=serialize_screen_task_state(prior),
        provider="openai", model="fixture/model", max_tokens=4200, reasoning=None,
        now_ms=2000, complete=complete,
    )
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_python_signatures == ("def add(a, b):",)
    assert phases == ["observation", "answer", "repair"]
    assert not next(entry.source for entry in state.source_ledger
                    if entry.source.id == superseded_id).active
    assert any(entry.source.active and entry.source.text == source_text
               for entry in state.source_ledger)
    data = pipeline._validation_input(result.answer, state=state, latest_correction="")
    assert data.required_python_imported_calls == ()
    assert validate_screen_answer(data).valid
    bad = json.loads(missing_definition)
    rejected = validate_screen_answer(replace(data, answer=_answer(bad["code"])))
    assert not rejected.valid
    assert ScreenAnswerIssueCode.PUBLIC_SIGNATURE_MISSING in rejected.issue_codes
