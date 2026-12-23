"""Closed Alpha replays for optional SQL metadata on Python module tasks."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from test_python_delivery_literals_pydantic import (
    PRESENTED_COMMENT_LAYOUT,
    assert_presented_code_equivalent,
)

from app.core.errors import AppError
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
    deserialize_screen_task_state,
    serialize_screen_task_state,
)

SAVED = json.loads(
    (Path(__file__).parent / "fixtures" / "screen_python_sql_metadata_replay.json").read_text(
        encoding="utf-8"
    )
)
EXPECTED_SCALARS = {
    "class": (
        "1", "2", "4.5", "5", "7", "50", "80", "100", "200", "300", "100.5",
        "'Standard'", "'Express'", "' Анна '", "' Томск '", "' Улица Ленина 10 '",
    ),
    "pytest": ("2", "3", "5", "-4", "1", "-3", "1.25", "2.5", "3.75", "'3'"),
}


def saved_observation_for(shape: str) -> str:
    return SAVED[shape]["observation"]


def _minimal_observation(*, code_language: str, python_shape: str | None) -> _ScreenObservation:
    # Same complete observation shape as the factory in test_screen_task_pipeline.py.
    return _ScreenObservation.model_validate_json(json.dumps({
        "task_kind": "code",
        "response_kind": "code_solution",
        "correction_mode": "refine",
        "objective": "Return the visible code solution.",
        "public_contract": ["Return complete code."],
        "constraints": [],
        "allow_join": False,
        "allow_cte": False,
        "allow_json": False,
        "allow_helper": False,
        "required_python_signatures": [],
        "required_python_calls": [],
        "required_sql_identifiers": [],
        "required_sql_clauses": [],
        "required_sql_bound_ids": [],
        "required_literals": [],
        "code_language": code_language,
        "python_shape": python_shape,
        "expected_sql_statement_kind": "select",
        "requested_item_count": None,
        "requested_item_count_explicit": False,
        "checklist_new_only": False,
        "checklist_scope": None,
        "visible_text": "Return the visible code solution.",
        "findings": [{
            "claim": "Complete code required.",
            "evidence": "Return the visible code solution.",
            "kind": "requirement",
            "supersedes": None,
        }],
        "sources": [{
            "text": "Return the visible code solution.",
            "kind": "task_text",
            "supersedes": None,
        }],
    })).checked()


@pytest.mark.parametrize("shape", ["class", "pytest"])
@pytest.mark.parametrize("kind", ["select", "insert", "update", "delete"])
def test_pure_python_profile_has_no_sql_proof_obligation(shape, kind):
    raw = json.loads(saved_observation_for(shape))
    raw["expected_sql_statement_kind"] = kind
    original = _ScreenObservation.model_validate_json(json.dumps(raw)).checked()

    result = _ground_python_observation(original, latest_correction="")

    assert result.expected_sql_statement_kind is None
    assert result.objective == original.objective
    assert result.constraints == original.constraints
    assert result.public_contract == original.public_contract
    assert result.sources == original.sources
    assert result.required_python_calls == original.required_python_calls
    assert result.required_python_signatures == original.required_python_signatures
    assert set(result.required_literals) == set(EXPECTED_SCALARS[shape])
    assert len(result.required_literals) == len(EXPECTED_SCALARS[shape])


@pytest.mark.parametrize("sql_field,value", [
    ("required_sql_identifiers", "users"),
    ("required_sql_clauses", "select"),
    ("required_sql_bound_ids", "user_id"),
])
def test_nonempty_sql_requirement_keeps_kind_and_fails_real_validator(sql_field, value):
    raw = json.loads(saved_observation_for("class"))
    raw[sql_field] = [value]
    original = _ScreenObservation.model_validate_json(json.dumps(raw)).checked()

    result = _ground_python_observation(original, latest_correction="")

    assert result.expected_sql_statement_kind == original.expected_sql_statement_kind
    assert getattr(result, sql_field) == [value]
    validation = validate_screen_answer(ScreenAnswerValidationInput(
        answer=SAVED["class"]["answer"],
        python_shape="class",
        expected_sql_statement_kind=result.expected_sql_statement_kind.value,
        required_sql_identifiers=tuple(result.required_sql_identifiers),
        required_sql_clauses=tuple(result.required_sql_clauses),
        required_sql_bound_ids=tuple(result.required_sql_bound_ids),
    ))
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in validation.issue_codes


@pytest.mark.parametrize("shape", ["class", "pytest"])
def test_actual_sql_execute_remains_unsupported_after_metadata_normalization(shape):
    original = _ScreenObservation.model_validate_json(saved_observation_for(shape)).checked()
    result = _ground_python_observation(original, latest_correction="")
    assert result.expected_sql_statement_kind is None
    code = (
        "class Example:\n    def run(self, cursor):\n"
        "        cursor.execute('SELECT 1')"
        if shape == "class"
        else "def test_example(cursor):\n    cursor.execute('SELECT 1')"
    )
    validation = validate_screen_answer(ScreenAnswerValidationInput(
        answer=f"Решение.\n\n```python\n{code}\n```",
        python_shape=shape,
        expected_sql_statement_kind=None,
    ))
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in validation.issue_codes


@pytest.mark.parametrize("code_language,python_shape", [
    ("python", "function"),
    ("sql", None),
])
def test_other_profiles_keep_their_sql_statement_metadata(code_language, python_shape):
    observation = _minimal_observation(
        code_language=code_language, python_shape=python_shape,
    )
    result = _ground_python_observation(observation, latest_correction="")
    assert result is observation
    assert result.expected_sql_statement_kind == observation.expected_sql_statement_kind


async def _run_saved_replay(
    shape: str,
    observation: str,
    *,
    truncated_first: bool = False,
    task_state: str | None = None,
):
    answer = SAVED[shape]["answer"]
    phases: list[str] = []
    budgets: list[int] = []
    observation_images: list[list[dict]] = []
    responses = iter((observation, answer))

    async def complete(messages, provider, model, **kwargs):
        phase = kwargs["screen_workload_phase"]
        phases.append(phase)
        budgets.append(kwargs["max_tokens"])
        if phase == "observation":
            observation_images.append([
                item for item in messages[1]["content"] if item["type"] == "image_url"
            ])
            if truncated_first and len(observation_images) == 1:
                raise AppError("truncated", 502, "incomplete_response")
        try:
            return next(responses)
        except StopIteration:
            pytest.fail(f"Unexpected additional provider phase: {phases}")

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/jpeg;base64,cHJvZmlsZQ==",
        latest_correction="Реши задачу.",
        context="",
        prior_solution_summary=None,
        task_action="continue" if task_state is not None else "new",
        task_state=task_state,
        provider="openai",
        model="test/no-network",
        max_tokens=4200,
        reasoning=None,
        now_ms=1000,
        complete=complete,
    )
    return result, phases, budgets, observation_images


@pytest.mark.parametrize("shape", ["class", "pytest"])
async def test_saved_observation_and_last_answer_pass_without_repair(shape):
    result, phases, budgets, _ = await _run_saved_replay(
        shape, saved_observation_for(shape),
    )
    if shape == "pytest":
        expected = PRESENTED_COMMENT_LAYOUT["sql_metadata_pytest"]
        assert result.answer == expected
        assert_presented_code_equivalent(SAVED[shape]["answer"], expected, result.answer)
    else:
        assert result.answer == SAVED[shape]["answer"]
    assert phases == ["observation", "answer"]
    assert budgets == [1800, 4200]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.expected_sql_statement_kind is None
    assert set(state.requirements.required_literals) == set(EXPECTED_SCALARS[shape])
    assert len(state.requirements.required_literals) == len(EXPECTED_SCALARS[shape])


async def test_truncated_observation_recovers_with_keyword_and_sql_metadata_grounding():
    raw = json.loads(saved_observation_for("class"))
    raw["required_literals"] = ["request_id=7"]
    raw["expected_sql_statement_kind"] = "select"
    result, phases, budgets, images = await _run_saved_replay(
        "class", json.dumps(raw, ensure_ascii=False), truncated_first=True,
    )
    assert result.answer == SAVED["class"]["answer"]
    assert phases == ["observation", "observation", "answer"]
    assert budgets == [1800, 4096, 4200]
    assert images[0] == images[1]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_literals == ("7",)
    assert state.requirements.expected_sql_statement_kind is None


@pytest.mark.parametrize("shape", ["class", "pytest"])
@pytest.mark.parametrize("kind", ["select", "insert", "update", "delete"])
def test_state_composition_clears_stale_module_sql_kind_without_losing_facts(shape, kind):
    raw = json.loads(saved_observation_for(shape))
    raw["expected_sql_statement_kind"] = kind
    previous = _ScreenObservation.model_validate_json(json.dumps(raw)).checked()
    state = _new_state(previous, now_ms=500)
    current = _ground_python_observation(previous, latest_correction="")
    assert current.expected_sql_statement_kind is None

    composed = _refine_state_metadata(state, current)

    assert composed.requirements.expected_sql_statement_kind is None
    assert composed.requirements.objective == current.objective
    assert composed.requirements.public_contract == tuple(current.public_contract)
    assert composed.requirements.constraints == tuple(current.constraints)
    assert composed.requirements.required_python_signatures == tuple(
        current.required_python_signatures
    )
    assert composed.requirements.required_python_calls == tuple(current.required_python_calls)
    assert set(composed.requirements.required_literals) == set(EXPECTED_SCALARS[shape])
    assert len(composed.requirements.required_literals) == len(EXPECTED_SCALARS[shape])
    assert composed.requirements.required_sql_identifiers == ()
    assert composed.requirements.required_sql_clauses == ()
    assert composed.requirements.required_sql_bound_ids == ()


@pytest.mark.parametrize("shape", ["class", "pytest"])
async def test_saved_answer_continues_stale_state_without_repair(shape):
    previous = _ScreenObservation.model_validate_json(saved_observation_for(shape)).checked()
    prior_state = _new_state(previous, now_ms=500)
    assert prior_state.requirements.expected_sql_statement_kind is not None
    serialized = serialize_screen_task_state(prior_state)

    result, phases, budgets, _ = await _run_saved_replay(
        shape, saved_observation_for(shape), task_state=serialized,
    )

    if shape == "pytest":
        expected = PRESENTED_COMMENT_LAYOUT["sql_metadata_pytest"]
        assert result.answer == expected
        assert_presented_code_equivalent(SAVED[shape]["answer"], expected, result.answer)
    else:
        assert result.answer == SAVED[shape]["answer"]
    assert phases == ["observation", "answer"]
    assert budgets == [1800, 4200]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.expected_sql_statement_kind is None
    assert state.requirements.objective == previous.objective
    assert state.requirements.public_contract == tuple(previous.public_contract)
    assert state.requirements.required_python_calls == tuple(previous.required_python_calls)
    assert set(state.requirements.required_literals) == set(EXPECTED_SCALARS[shape])


@pytest.mark.parametrize("sql_field,value", [
    ("required_sql_identifiers", "users"),
    ("required_sql_clauses", "select"),
    ("required_sql_bound_ids", "user_id"),
])
def test_accumulated_sql_requirement_keeps_kind_and_real_validator_rejects(sql_field, value):
    raw = json.loads(saved_observation_for("class"))
    raw[sql_field] = [value]
    previous = _ScreenObservation.model_validate_json(json.dumps(raw)).checked()
    state = _new_state(previous, now_ms=500)
    raw[sql_field] = []
    raw["correction_mode"] = "accumulate"
    current = _ground_python_observation(
        _ScreenObservation.model_validate_json(json.dumps(raw)).checked(),
        latest_correction="",
    )
    assert current.expected_sql_statement_kind is None

    composed = _refine_state_metadata(state, current)

    assert composed.requirements.expected_sql_statement_kind == previous.expected_sql_statement_kind
    assert getattr(composed.requirements, sql_field) == (value,)
    validation = validate_screen_answer(_validation_input(
        SAVED["class"]["answer"], state=composed, latest_correction="",
    ))
    assert ScreenAnswerIssueCode.PYTHON_PROFILE_UNSUPPORTED in validation.issue_codes


def test_python_function_sql_kind_survives_state_continuation():
    previous = _minimal_observation(code_language="python", python_shape="function")
    state = _new_state(previous, now_ms=500)
    current = previous.model_copy(update={"expected_sql_statement_kind": None}).checked()

    composed = _refine_state_metadata(state, current)

    assert composed.requirements.expected_sql_statement_kind == previous.expected_sql_statement_kind


def _saved_grounded_prior_with_stale_kind(shape: str) -> _ScreenObservation:
    saved = _ScreenObservation.model_validate_json(saved_observation_for(shape)).checked()
    raw = _ground_python_observation(saved, latest_correction="").model_dump(mode="json")
    raw["expected_sql_statement_kind"] = "select"
    return _ScreenObservation.model_validate_json(json.dumps(raw)).checked()


def _absent_shape_accumulation(shape: str) -> _ScreenObservation:
    # Ground the saved explicit profile first: null shape bypasses unrelated
    # composite-literal grounding, which would require answer repair for pytest.
    raw = _saved_grounded_prior_with_stale_kind(shape).model_dump(mode="json")
    raw["python_shape"] = None
    raw["expected_sql_statement_kind"] = "update"
    raw["correction_mode"] = "accumulate"
    return _ScreenObservation.model_validate_json(json.dumps(raw)).checked()


@pytest.mark.parametrize("shape", ["class", "pytest"])
def test_absent_current_shape_resolves_module_profile_before_sql_kind_conflict(shape):
    previous = _saved_grounded_prior_with_stale_kind(shape)
    state = _new_state(previous, now_ms=500)
    current = _absent_shape_accumulation(shape)
    grounded = _ground_python_observation(current, latest_correction="")
    assert grounded is current

    composed = _refine_state_metadata(state, grounded)

    assert composed.requirements.python_shape == previous.python_shape
    assert composed.requirements.expected_sql_statement_kind is None
    assert composed.requirements.objective == previous.objective
    assert composed.requirements.public_contract == tuple(previous.public_contract)
    assert composed.requirements.constraints == tuple(previous.constraints)
    assert composed.requirements.required_python_signatures == tuple(
        previous.required_python_signatures
    )
    assert composed.requirements.required_python_calls == tuple(previous.required_python_calls)
    assert set(composed.requirements.required_literals) == set(EXPECTED_SCALARS[shape])
    assert len(composed.requirements.required_literals) == len(EXPECTED_SCALARS[shape])
    assert composed.requirements.required_sql_identifiers == ()
    assert composed.requirements.required_sql_clauses == ()
    assert composed.requirements.required_sql_bound_ids == ()


@pytest.mark.parametrize("shape", ["class", "pytest"])
async def test_saved_answer_continues_absent_shape_conflicting_kind_without_repair(shape):
    previous = _saved_grounded_prior_with_stale_kind(shape)
    serialized = serialize_screen_task_state(_new_state(previous, now_ms=500))
    current = _absent_shape_accumulation(shape)

    result, phases, budgets, _ = await _run_saved_replay(
        shape, current.model_dump_json(), task_state=serialized,
    )

    if shape == "pytest":
        expected = PRESENTED_COMMENT_LAYOUT["sql_metadata_pytest"]
        assert result.answer == expected
        assert_presented_code_equivalent(SAVED[shape]["answer"], expected, result.answer)
    else:
        assert result.answer == SAVED[shape]["answer"]
    assert phases == ["observation", "answer"]
    assert budgets == [1800, 4200]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.python_shape == previous.python_shape
    assert state.requirements.expected_sql_statement_kind is None
    assert state.requirements.objective == previous.objective
    assert state.requirements.public_contract == tuple(previous.public_contract)
    assert state.requirements.constraints == tuple(previous.constraints)
    assert state.requirements.required_python_calls == tuple(previous.required_python_calls)
    assert set(state.requirements.required_literals) == set(EXPECTED_SCALARS[shape])


@pytest.mark.parametrize("sql_field,value", [
    ("required_sql_identifiers", "users"),
    ("required_sql_clauses", "select"),
    ("required_sql_bound_ids", "user_id"),
])
def test_conflicting_kinds_still_reject_each_merged_sql_requirement(sql_field, value):
    previous_raw = json.loads(saved_observation_for("class"))
    previous_raw[sql_field] = [value]
    previous = _ScreenObservation.model_validate_json(json.dumps(previous_raw)).checked()
    state = _new_state(previous, now_ms=500)
    current = _absent_shape_accumulation("class")

    with pytest.raises(ScreenTaskPipelineError) as caught:
        _refine_state_metadata(state, current)

    assert caught.value.code == "invalid_screen_observation"


@pytest.mark.parametrize("code_language,python_shape", [
    ("python", "function"),
    ("sql", None),
])
def test_conflicting_kinds_still_reject_other_resolved_profiles(code_language, python_shape):
    previous = _minimal_observation(
        code_language=code_language, python_shape=python_shape,
    )
    state = _new_state(previous, now_ms=500)
    current_raw = previous.model_dump(mode="json")
    current_raw["expected_sql_statement_kind"] = "update"
    current_raw["correction_mode"] = "accumulate"
    current = _ScreenObservation.model_validate_json(json.dumps(current_raw)).checked()

    with pytest.raises(ScreenTaskPipelineError) as caught:
        _refine_state_metadata(state, current)

    assert caught.value.code == "invalid_screen_observation"
