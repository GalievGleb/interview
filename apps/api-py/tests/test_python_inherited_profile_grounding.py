"""Raw continued Python observations use the retained profile for grounding."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from test_python_delivery_literals_pydantic import (
    PRESENTED_COMMENT_LAYOUT,
    assert_presented_code_equivalent,
)

from app.services.screen_answer_validator import (
    ScreenAnswerIssueCode,
    ScreenAnswerValidationInput,
    validate_screen_answer,
)
from app.services.screen_task_pipeline import (
    ScreenTaskPipelineError,
    _ground_python_observation,
    _new_state,
    _refine_state_metadata,
    _ScreenObservation,
    _validation_input,
    run_screen_task_pipeline,
)
from app.services.screen_task_state import (
    CorrectionMode,
    PythonShape,
    ScreenCodeLanguage,
    SqlStatementKind,
    deserialize_screen_task_state,
    serialize_screen_task_state,
)

SAVED = json.loads(
    (Path(__file__).parent / "fixtures" / "screen_python_sql_metadata_replay.json").read_text(
        encoding="utf-8"
    )
)
PYTEST_SCALARS = {"2", "3", "5", "-4", "1", "-3", "1.25", "2.5", "3.75", "'3'"}


def _saved(shape: str) -> _ScreenObservation:
    return _ScreenObservation.model_validate_json(SAVED[shape]["observation"]).checked()


def _prior_state(shape: str):
    return _new_state(_ground_python_observation(_saved(shape), latest_correction=""), now_ms=500)


def _raw_continuation(shape: str) -> _ScreenObservation:
    changes = {
        "python_shape": None,
        "correction_mode": CorrectionMode.ACCUMULATE,
        "expected_sql_statement_kind": SqlStatementKind.UPDATE,
    }
    if shape == "class":
        changes["required_literals"] = ["request_id=7"]
    return _saved(shape).model_copy(update=changes).checked()


@pytest.mark.parametrize("shape", ["pytest", "class"])
def test_raw_continuation_passes_real_validator_with_inherited_profile(shape):
    state = _prior_state(shape)
    raw = _raw_continuation(shape)
    grounded = _ground_python_observation(raw, latest_correction="", state=state)
    composed = _refine_state_metadata(state, grounded)
    validation = validate_screen_answer(_validation_input(
        SAVED[shape]["answer"], state=composed, latest_correction="",
    ))

    assert grounded.python_shape is None
    assert grounded.objective == raw.objective
    assert grounded.public_contract == raw.public_contract
    assert grounded.constraints == raw.constraints
    assert grounded.sources == raw.sources
    assert grounded.required_python_calls == raw.required_python_calls
    assert grounded.required_python_signatures == raw.required_python_signatures
    assert grounded.required_sql_identifiers == raw.required_sql_identifiers
    assert grounded.required_sql_clauses == raw.required_sql_clauses
    assert grounded.required_sql_bound_ids == raw.required_sql_bound_ids
    assert composed.requirements.python_shape == PythonShape(shape)
    assert composed.requirements.expected_sql_statement_kind is None
    if shape == "pytest":
        assert set(grounded.required_literals) == PYTEST_SCALARS
        assert len(grounded.required_literals) == 10
        assert set(composed.requirements.required_literals) == PYTEST_SCALARS
    else:
        assert grounded.required_literals == ["7"]
        assert len(composed.requirements.required_literals) == 16
    assert validation.valid, validation.issue_codes


def test_raw_pytest_without_inherited_grounding_fails_real_validator():
    state = _prior_state("pytest")
    raw = _raw_continuation("pytest")
    ungrounded = _ground_python_observation(raw, latest_correction="")
    composed = _refine_state_metadata(state, ungrounded)
    validation = validate_screen_answer(_validation_input(
        SAVED["pytest"]["answer"], state=composed, latest_correction="",
    ))
    assert not validation.valid
    assert {
        ScreenAnswerIssueCode.REQUIRED_COVERAGE_MISSING,
        ScreenAnswerIssueCode.VISIBLE_LITERAL_MISSING,
    }.issubset(validation.issue_codes)

    explicit = raw.model_copy(update={"python_shape": PythonShape.PYTEST}).checked()
    explicit_grounded = _ground_python_observation(explicit, latest_correction="")
    explicit_composed = _refine_state_metadata(state, explicit_grounded)
    explicit_validation = validate_screen_answer(_validation_input(
        SAVED["pytest"]["answer"], state=explicit_composed, latest_correction="",
    ))
    assert explicit_validation.valid, explicit_validation.issue_codes


def test_raw_class_keyword_exceeds_capacity_without_grounding():
    state = _prior_state("class")
    raw = _raw_continuation("class")
    with pytest.raises(ScreenTaskPipelineError) as exc_info:
        _refine_state_metadata(state, _ground_python_observation(raw, latest_correction=""))
    assert exc_info.value.code == "invalid_screen_observation"

    explicit = raw.model_copy(update={"python_shape": PythonShape.CLASS}).checked()
    composed = _refine_state_metadata(
        state, _ground_python_observation(explicit, latest_correction=""),
    )
    validation = validate_screen_answer(_validation_input(
        SAVED["class"]["answer"], state=composed, latest_correction="",
    ))
    assert validation.valid, validation.issue_codes


@pytest.mark.parametrize("shape", ["pytest", "class"])
async def test_raw_continuation_pipeline_accepts_unchanged_answer_without_repair(shape):
    state = serialize_screen_task_state(_prior_state(shape))
    raw = _raw_continuation(shape).model_dump_json()
    phases: list[str] = []
    responses = iter((raw, SAVED[shape]["answer"]))

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        try:
            return next(responses)
        except StopIteration:
            pytest.fail(f"Unexpected repair phase: {phases}")

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="continue", task_state=state, provider="openai",
        model="test/no-network", max_tokens=4200, reasoning=None,
        now_ms=1000, complete=complete,
    )
    assert phases == ["observation", "answer"]
    if shape == "pytest":
        expected = PRESENTED_COMMENT_LAYOUT["sql_metadata_pytest"]
        assert result.answer == expected
        assert_presented_code_equivalent(SAVED[shape]["answer"], expected, result.answer)
    else:
        assert result.answer == SAVED[shape]["answer"]
    resolved = deserialize_screen_task_state(result.serialized_task_state)
    assert resolved.requirements.python_shape == PythonShape(shape)


def test_no_state_exact_new_and_prior_function_do_not_supply_profile():
    raw = _raw_continuation("pytest")
    assert _ground_python_observation(raw, latest_correction="") is raw

    exact_new = raw.model_copy(update={"correction_mode": CorrectionMode.EXACT_NEW}).checked()
    assert _ground_python_observation(
        exact_new, latest_correction="", state=_prior_state("pytest"),
    ) is exact_new

    function_state = _prior_state("pytest")
    function_state = function_state.model_copy(update={
        "requirements": function_state.requirements.model_copy(update={
            "python_shape": PythonShape.FUNCTION,
        }),
    })
    assert _ground_python_observation(
        raw, latest_correction="", state=function_state,
    ) is raw


def test_non_python_current_or_prior_does_not_supply_profile():
    raw = _raw_continuation("pytest")
    state = _prior_state("pytest")
    sql_current = raw.model_copy(update={
        "code_language": ScreenCodeLanguage.SQL,
        "required_python_calls": [],
        "required_python_signatures": [],
    }).checked()
    assert _ground_python_observation(
        sql_current, latest_correction="", state=state,
    ) is sql_current

    sql_prior = _saved("class").model_copy(update={
        "code_language": ScreenCodeLanguage.SQL,
        "python_shape": None,
        "required_python_calls": [],
        "required_python_signatures": [],
    }).checked()
    sql_state = _new_state(sql_prior, now_ms=500)
    assert _ground_python_observation(
        raw, latest_correction="", state=sql_state,
    ) is raw


def test_explicit_current_profile_wins_over_retained_profile():
    raw = _raw_continuation("pytest")
    explicit = raw.model_copy(update={"python_shape": PythonShape.PYTEST}).checked()
    grounded = _ground_python_observation(
        explicit, latest_correction="", state=_prior_state("class"),
    )
    assert grounded.python_shape == PythonShape.PYTEST
    assert set(grounded.required_literals) == PYTEST_SCALARS

    explicit_function = raw.model_copy(update={"python_shape": PythonShape.FUNCTION}).checked()
    assert _ground_python_observation(
        explicit_function, latest_correction="", state=_prior_state("class"),
    ) is explicit_function


@pytest.mark.parametrize("sql_field,value", [
    ("required_sql_identifiers", "users"),
    ("required_sql_clauses", "select"),
    ("required_sql_bound_ids", "user_id"),
])
def test_inherited_profile_still_rejects_genuine_sql_requirement(sql_field, value):
    raw = _raw_continuation("class").model_copy(update={sql_field: [value]}).checked()
    grounded = _ground_python_observation(
        raw, latest_correction="", state=_prior_state("class"),
    )
    assert grounded.expected_sql_statement_kind is not None
    validation = validate_screen_answer(ScreenAnswerValidationInput(
        answer=SAVED["class"]["answer"], python_shape="class",
        expected_sql_statement_kind=grounded.expected_sql_statement_kind.value,
        required_sql_identifiers=tuple(grounded.required_sql_identifiers),
        required_sql_clauses=tuple(grounded.required_sql_clauses),
        required_sql_bound_ids=tuple(grounded.required_sql_bound_ids),
    ))
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in validation.issue_codes


def test_inherited_profile_still_rejects_actual_sql_execute_call():
    state = _prior_state("class")
    grounded = _ground_python_observation(
        _raw_continuation("class"), latest_correction="", state=state,
    )
    composed = _refine_state_metadata(state, grounded)
    assert composed.requirements.expected_sql_statement_kind is None
    validation = validate_screen_answer(ScreenAnswerValidationInput(
        answer="```python\nclass Example:\n    def run(self, cursor):\n"
        "        cursor.execute('SELECT 1')\n```",
        python_shape="class", expected_sql_statement_kind=None,
    ))
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in validation.issue_codes


async def test_new_task_pipeline_has_no_inherited_state():
    phases: list[str] = []
    raw_payload = _saved("pytest").model_dump(mode="json")
    raw_payload.update({
        "python_shape": None,
        "correction_mode": "refine",
        "objective": "Write a Python function add(a, b) returning a + b.",
        "public_contract": [],
        "constraints": [],
        "required_python_calls": [],
        "required_python_signatures": ["def add(a, b):"],
        "required_literals": [],
        "expected_sql_statement_kind": None,
        "visible_text": "Write a Python function add(a, b) returning a + b.",
        "findings": [{
            "claim": "Write function add.", "evidence": "Write function add(a, b).",
            "kind": "requirement", "supersedes": None,
        }],
        "sources": [{
            "text": "Write a Python function add(a, b) returning a + b.",
            "kind": "task_text", "supersedes": None,
        }],
    })
    raw = _ScreenObservation.model_validate_json(json.dumps(raw_payload)).checked().model_dump_json()
    answer = "```python\ndef add(a, b):\n    return a + b\n```"
    responses = iter((raw, answer))

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        try:
            return next(responses)
        except StopIteration:
            pytest.fail(f"Unexpected provider phase: {phases}")

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="new", task_state=None,
        provider="openai", model="test/no-network", max_tokens=4200,
        reasoning=None, now_ms=1000, complete=complete,
    )
    resolved = deserialize_screen_task_state(result.serialized_task_state)
    assert phases == ["observation", "answer"]
    assert result.answer == answer
    assert resolved.requirements.python_shape == PythonShape.FUNCTION
    assert resolved.requirements.required_literals == ()
