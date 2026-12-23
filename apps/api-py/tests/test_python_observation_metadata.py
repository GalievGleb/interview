"""Public completion replay through extraction, grounding and the real validator."""

from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path

import pytest

from app.core.errors import AppError
from app.services import screen_task_pipeline as pipeline
from app.services.screen_answer_validator import validate_screen_answer
from app.services.screen_task_state import deserialize_screen_task_state

_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "screen_python_observation_metadata_replay.json")
    .read_text(encoding="utf-8")
)
_FIELDS = [
    "request_id", "customer_name", "city", "address", "package_count",
    "weight_kg", "service", "comment",
]


def _payload():
    return json.loads(_FIXTURE["raw_observation"])


@pytest.mark.parametrize("shape", ["class", "pytest"])
def test_canonical_boundary_preserves_every_other_strictly_parsed_field(shape):
    value = _payload()
    value.update(python_shape=shape, requested_item_count_explicit=True, checklist_new_only=True)
    observation = pipeline._ScreenObservation.model_validate_json(json.dumps(value), strict=True)
    with pytest.raises(ValueError, match="checklist metadata requires"):
        observation.checked()
    canonical = pipeline._canonicalize_python_module_metadata(observation).checked()
    assert canonical.requested_item_count is None
    assert canonical.requested_item_count_explicit is False
    assert canonical.checklist_new_only is False
    assert canonical.checklist_scope is None
    original = observation.model_dump()
    actual = canonical.model_dump()
    for name in ("requested_item_count", "requested_item_count_explicit",
                 "checklist_new_only", "checklist_scope"):
        original.pop(name)
        actual.pop(name)
    assert actual == original
    assert canonical.sources == observation.sources
    assert observation.requested_item_count == 1


async def _extract(payload):
    async def complete(*args, **kwargs):
        return json.dumps(payload, ensure_ascii=False)

    return await pipeline._extract_observation(
        image="data:image/png;base64,cHVibGlj", state=None, latest_correction="",
        context="", provider="openai", model="fixture/model", reasoning=None,
        complete=complete,
    )


@pytest.mark.parametrize("incomplete_first", [False, True])
async def test_exact_public_class_observation_reaches_real_validator(incomplete_first):
    phases = []
    budgets = []

    async def complete(messages, provider, model, **kwargs):
        phase = kwargs["screen_workload_phase"]
        phases.append(phase)
        budgets.append(kwargs["max_tokens"])
        if incomplete_first and len(phases) == 1:
            raise AppError("Model output truncated", 502, "incomplete_response")
        if phase == "observation":
            return _FIXTURE["raw_observation"]
        assert phase == "answer", "The valid saved module must not need repair"
        return _FIXTURE["module_answer"]

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning={"effort": "medium"}, now_ms=1000,
        complete=complete,
    )
    assert phases == (["observation", "observation", "answer"] if incomplete_first
                      else ["observation", "answer"])
    assert budgets[:2] == ([1800, 4096] if incomplete_first else [1800, 4200])
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.objective == (
        "Написать Pydantic v2 модель DeliveryRequest. Вернуть полный код с импортами "
        "и примером создания объекта."
    )
    assert state.requirements.requested_item_count is None
    assert state.requirements.requested_item_count_explicit is False
    assert state.requirements.checklist_new_only is False
    assert state.requirements.checklist_scope is None
    serialized = json.loads(result.serialized_task_state)
    assert serialized["requirements"]["public_contract"] == ["DeliveryRequest", *_FIELDS]
    source_text = "\n".join(item.source.text for item in state.source_ledger)
    assert _payload()["sources"][0]["text"] in source_text
    assert "request_id=True и package_count=False недопустимы" in source_text
    assert "request_id=True и package_count=False недопустимы" in "\n".join(
        state.requirements.constraints
    )
    assert "assert req.customer_name == 'Анна'" in result.answer
    assert "assert req.city == 'Томск'" in result.answer
    assert "assert req.comment is None" in result.answer
    assert validate_screen_answer(pipeline._validation_input(
        result.answer, state=state, latest_correction=""
    )).valid


async def test_pytest_incidental_metadata_uses_one_extraction_and_valid_module():
    value = _payload()
    value.update(
        objective="Написать тесты для calculator.add(a, b)", python_shape="pytest",
        public_contract=[], constraints=[], required_python_calls=["pytest.raises"],
        required_literals=["2", "3", "5", "TypeError"], expected_sql_statement_kind=None,
        visible_text="Написать тесты для calculator.add(a, b), 2 + 3 = 5, TypeError",
        findings=[{"claim": "Проверить сумму и TypeError", "evidence": "2 + 3 = 5, TypeError",
                   "kind": "requirement", "supersedes": None}],
        sources=[{"text": "Тесты calculator.add(a, b), 2 + 3 = 5, TypeError",
                  "kind": "task_text", "supersedes": None}],
        requested_item_count_explicit=True, checklist_new_only=True,
    )
    code = (
        "import pytest\n# Импортировать pytest.\nfrom calculator import add\n"
        "# Импортировать функцию.\ndef test_add():\n    assert add(2, 3) == 5\n"
        "    # Проверить сумму.\ndef test_invalid():\n    with pytest.raises(TypeError):\n"
        "        add('3', 2)"
    )
    phases = []

    async def complete(*args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        return (json.dumps(value, ensure_ascii=False) if phases[-1] == "observation"
                else json.dumps({"explanation": "Проверить решение.", "code": code}))

    result = await pipeline.run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,cHVibGlj",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="new", task_state=None, provider="openai", model="fixture/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    assert phases == ["observation", "answer"]
    assert result.answer == f"Проверить решение.\n\n```python\n{code}\n```"
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.requested_item_count is None
    assert state.requirements.checklist_scope is None
    assert state.requirements.checklist_new_only is False
    assert state.requirements.requested_item_count_explicit is False
    assert validate_screen_answer(pipeline._validation_input(
        result.answer, state=state, latest_correction=""
    )).valid


@pytest.mark.parametrize("mutation", [
    "count_type", "count_range", "flag_type", "scope_enum", "unknown",
    "blank_source", "blank_evidence", "missing_shape", "missing_count", "objective_size",
])
async def test_invalid_supplied_fields_remain_rejected(mutation):
    value = _payload()
    value.update(requested_item_count=None, requested_item_count_explicit=False,
                 checklist_new_only=False, checklist_scope=None)
    pipeline._ScreenObservation.model_validate_json(json.dumps(value), strict=True).checked()
    if mutation == "count_type":
        value["requested_item_count"] = "1"
    elif mutation == "count_range":
        value["requested_item_count"] = 21
    elif mutation == "flag_type":
        value["checklist_new_only"] = "false"
    elif mutation == "scope_enum":
        value["checklist_scope"] = "invalid"
    elif mutation == "unknown":
        value["unknown"] = True
    elif mutation == "blank_source":
        value["sources"][0]["text"] = " "
    elif mutation == "blank_evidence":
        value["findings"][0]["evidence"] = " "
    elif mutation == "missing_shape":
        value.pop("python_shape")
    elif mutation == "objective_size":
        value["objective"] = "x" * 10000
    else:
        value.pop("requested_item_count")
    with pytest.raises(pipeline.ScreenTaskPipelineError, match="прочитать экран"):
        await _extract(value)


@pytest.mark.parametrize("kind,language,shape", [
    ("code_solution", "sql", None), ("code_solution", "python", "function"),
    ("code_solution", "python", "script"), ("direct_answer", "python", "class"),
    ("analysis_findings", "python", "class"), ("execution_result", "python", "class"),
])
async def test_other_paths_still_reject_incidental_metadata(kind, language, shape):
    value = _payload()
    value.update(response_kind=kind, code_language=language, python_shape=shape,
                 required_python_calls=[], requested_item_count=None,
                 requested_item_count_explicit=False, checklist_new_only=False,
                 checklist_scope=None)
    if kind != "code_solution":
        request = {
            "direct_answer": "Name the framework used by this class; do not write code.",
            "analysis_findings": "Explain how this class works; do not write code.",
            "execution_result": "Give the execution output of this class; do not write code.",
        }[kind]
        for source in value["sources"]:
            if source["kind"] == "task_text":
                source["text"] = request
    # Establish a valid control before introducing one inapplicable field.
    pipeline._ScreenObservation.model_validate_json(json.dumps(value), strict=True).checked()
    value["checklist_scope"] = "mixed"
    with pytest.raises(pipeline.ScreenTaskPipelineError):
        await _extract(value)


async def test_real_checklist_metadata_and_count_provenance_remain_authoritative():
    value = _payload()
    value.update(response_kind="checklist", requested_item_count=3,
                 requested_item_count_explicit=True, checklist_new_only=True)
    for source in value["sources"]:
        if source["kind"] == "task_text":
            source["text"] = "Give three new checklist items for this class; do not write code."
    result = await _extract(value)
    assert result.requested_item_count == 3
    assert result.requested_item_count_explicit is True
    assert result.checklist_new_only is True
    assert result.checklist_scope == "mixed"
    invalid = deepcopy(value)
    invalid["requested_item_count_explicit"] = False
    with pytest.raises(pipeline.ScreenTaskPipelineError):
        await _extract(invalid)
