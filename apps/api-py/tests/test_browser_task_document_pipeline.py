from __future__ import annotations

import hashlib
import json

import pytest

from app.routers.chat import ScreenAssistPayload
from app.services import provider_adapter
from app.services.browser_task_document import BrowserTaskDocument
from app.services.screen_answer_validator import ScreenAnswerIssueCode, validate_screen_answer
from app.services.screen_task_pipeline import (
    _answer_prompt,
    _checklist_prompt,
    _extract_observation,
    _generate_analysis_answer,
    _generate_code_answer,
    _generate_direct_answer,
    _generate_execution_result,
    _new_state,
    _validation_input,
    run_screen_task_pipeline,
)
from app.services.screen_task_state import (
    ChecklistScope,
    ScreenResponseKind,
    deserialize_screen_task_state,
)

IMAGE = "data:image/jpeg;base64,QUJD"


def document(*, tab_id=8, document_id="task-1", revision="rev-1", text=None,
             url="https://www.codewars.com/kata/task-1/train/python"):
    return {
        "version": 1, "captureId": "capture-1", "tabId": tab_id,
        "documentId": document_id, "url": url,
        "title": "Odd integer", "revision": revision, "capturedAtMs": 1000,
        "completeness": "complete", "issues": [],
        "documents": [
            {"id": "statement", "role": "statement", "label": "Instructions", "language": "text",
             "text": text or ("Implement find_it(values). " + "word " * 2400 + "FINAL_CONDITION_AFTER_10000")},
            {"id": "solution", "role": "solution", "label": "Solution", "language": "ace/mode/python",
             "text": "def find_it(values):\n    return value\n"},
            {"id": "tests", "role": "tests", "label": "Sample Tests", "language": "python",
             "text": "from solution import find_it\n" + "\n".join(
                 f"assert find_it([{number}]) == {number} # SAMPLE_{number}"
                 for number in range(1, 34)) + "\n# LAST_SAMPLE_33"},
        ],
    }


def observation(*, shape="function", response_kind="direct_answer"):
    return json.dumps({
        "task_kind": "code", "response_kind": response_kind, "correction_mode": "accumulate",
        "objective": "Implement find_it", "public_contract": [], "constraints": [],
        "allow_join": False, "allow_cte": False, "allow_json": False, "allow_helper": False,
        "required_python_signatures": ["def find_it(values):"], "required_python_calls": [],
        "required_sql_identifiers": [], "required_sql_clauses": [],
        "required_sql_bound_ids": [], "required_literals": [],
        "code_language": "python", "python_shape": shape,
        "expected_sql_statement_kind": None, "requested_item_count": None,
        "requested_item_count_explicit": False, "checklist_new_only": False,
        "checklist_scope": None, "visible_text": "Implement find_it",
        "findings": [{"claim": "Implement find_it", "evidence": "Visible instruction", "kind": "requirement", "supersedes": None}],
        "sources": [{"text": "Implement find_it", "kind": "task_text", "supersedes": None}],
    })


async def pipeline(doc, *, state=None, action="new", screenshot=IMAGE, correction="", shape="function"):
    prompts = []

    async def complete(messages, _provider, _model, **options):
        prompts.append((options["screen_workload_phase"], messages))
        if options["screen_workload_phase"] == "observation":
            if doc is None and screenshot != IMAGE:
                # This fixture represents a new generic screenshot, not the old function task.
                raw = json.loads(observation(response_kind="direct_answer"))
                raw["sources"][0]["text"] = "A new screenshot task"
                return json.dumps(raw)
            return observation(
                shape=shape,
                response_kind="code_solution" if state is not None and correction.strip() else "direct_answer",
            )
        if doc is None and screenshot != IMAGE:
            digest = hashlib.sha256(screenshot.encode()).hexdigest()[:16]
            return json.dumps({
                "answer": "A new screenshot task", "finding_ids": [f"f-{digest}-1"],
                "source_ids": [f"s-{digest}-1"],
            })
        return (
            "Найти нечётное значение.\n\n```python\n"
            "def find_it(values):\n"
            "    # Объявить функцию с входными значениями.\n"
            "    return values[0]\n"
            "    # Вернуть значение из списка.\n"
            "```"
        )

    result = await run_screen_task_pipeline(
        previous_images=(), current_image=screenshot, latest_correction=correction,
        context="", prior_solution_summary=None, task_action=action, task_state=state,
        browser_task_document=doc, provider="openai", model="safe/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    return result, prompts


@pytest.mark.asyncio
async def test_full_document_tails_and_indentation_reach_observation_answer_and_state():
    doc = document()
    result, prompts = await pipeline(doc)
    assert "FINAL_CONDITION_AFTER_10000" in json.dumps(prompts[0][1], ensure_ascii=False)
    assert "LAST_SAMPLE_33" in json.dumps(prompts[-1][1], ensure_ascii=False)
    assert "    return value" in json.dumps(prompts[-1][1], ensure_ascii=False)
    assert deserialize_screen_task_state(result.serialized_task_state).browser_task_document.documents[1].text == doc["documents"][1]["text"]


@pytest.mark.asyncio
@pytest.mark.parametrize("identity_change", [
    {"tab_id": 9},
    {"document_id": "task-2"},
    {"url": "https://www.codewars.com/kata/task-2/train/python"},
])
async def test_new_browser_identity_and_unrelated_screenshot_drop_prior_document(identity_change):
    first, _ = await pipeline(document())
    changed, prompts = await pipeline(
        document(**identity_change, text="Implement find_it. NEW_TASK_ONLY"),
        state=first.serialized_task_state, action="continue",
    )
    changed_document = deserialize_screen_task_state(changed.serialized_task_state).browser_task_document
    assert changed_document.identity != BrowserTaskDocument.model_validate(document()).identity
    assert "FINAL_CONDITION_AFTER_10000" not in json.dumps(prompts[0][1])
    screenshot, prompts = await pipeline(None, state=changed.serialized_task_state, action="continue", screenshot=IMAGE + "AA")
    assert deserialize_screen_task_state(screenshot.serialized_task_state).browser_task_document is None
    assert "LAST_SAMPLE_33" not in json.dumps(prompts[-1][1])


@pytest.mark.asyncio
async def test_unrelated_screenshot_does_not_replay_previous_browser_pixels():
    first, _ = await pipeline(document())
    phases = []

    async def complete(messages, provider, model, **options):
        phases.append(options["screen_workload_phase"])
        if options["screen_workload_phase"] == "observation":
            raw = json.loads(observation(response_kind="direct_answer"))
            raw["sources"][0]["text"] = "A new screenshot task"
            return json.dumps(raw)
        digest = hashlib.sha256((IMAGE + "AA").encode()).hexdigest()[:16]
        return json.dumps({
            "answer": "new screenshot", "finding_ids": [f"f-{digest}-1"],
            "source_ids": [f"s-{digest}-1"],
        })

    result = await run_screen_task_pipeline(
        previous_images=(IMAGE,), current_image=IMAGE + "AA",
        latest_correction="", context="", prior_solution_summary=None,
        task_action="continue", task_state=first.serialized_task_state,
        browser_task_document=None, provider="openai", model="safe/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    assert phases == ["observation", "answer"]
    assert deserialize_screen_task_state(result.serialized_task_state).browser_task_document is None


@pytest.mark.asyncio
async def test_same_identity_revision_replaces_text_and_correction_retains_current():
    first, _ = await pipeline(document())
    revised_doc = document(revision="rev-2", text="Implement find_it. NEW_REVISION_END")
    revised, prompts = await pipeline(revised_doc, state=first.serialized_task_state, action="continue")
    assert "NEW_REVISION_END" in json.dumps(prompts[-1][1])
    assert "FINAL_CONDITION_AFTER_10000" not in json.dumps(prompts[-1][1])
    corrected, prompts = await pipeline(None, state=revised.serialized_task_state, action="continue", correction="Clarify", screenshot=IMAGE)
    assert "NEW_REVISION_END" in json.dumps(prompts[-1][1])
    assert deserialize_screen_task_state(corrected.serialized_task_state).browser_task_document.revision == "rev-2"


@pytest.mark.asyncio
async def test_sample_tests_do_not_turn_an_implementation_request_into_pytest():
    doc = BrowserTaskDocument.model_validate(document())

    async def complete(*args, **kwargs):
        return observation(shape="pytest", response_kind="code_solution")

    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction="", context="",
        browser_task_document=doc, provider="openai", model="safe/model",
        reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == "function"
    assert observed.response_kind == ScreenResponseKind.CODE_SOLUTION


@pytest.mark.asyncio
@pytest.mark.parametrize("correction", [
    "Write pytest tests for the existing find_it(values) function "
    "from solution. Do not implement or redefine find_it.",
    "Напиши тесты для существующей find_it(values) из solution. Не реализуй find_it.",
    "Return full Python code for pytest tests for the existing find_it(values) "
    "function from solution. Do not implement or redefine find_it.",
], ids=["english", "russian", "code_for_pytest"])
async def test_explicit_latest_pytest_correction_overrides_implementation_statement(correction):
    doc = BrowserTaskDocument.model_validate(document())

    async def complete(*args, **kwargs):
        return observation(shape="pytest", response_kind="code_solution")

    observed = await _extract_observation(
        image=IMAGE, state=None,
        latest_correction=correction,
        context="", browser_task_document=doc, provider="openai",
        model="safe/model", reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == "pytest"
    assert observed.response_kind == ScreenResponseKind.CODE_SOLUTION


@pytest.mark.asyncio
async def test_later_test_withdrawal_restores_documented_function_request():
    doc = BrowserTaskDocument.model_validate(document())

    async def complete(*args, **kwargs):
        return observation(shape="pytest", response_kind="code_solution")

    observed = await _extract_observation(
        image=IMAGE, state=None,
        latest_correction=(
            "Write pytest tests for the existing find_it(values) function from solution. "
            "Do not write tests; implement find_it instead."
        ),
        context="", browser_task_document=doc, provider="openai",
        model="safe/model", reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == "function"
    assert observed.response_kind == ScreenResponseKind.CODE_SOLUTION


@pytest.mark.asyncio
async def test_explicit_calculator_test_request_keeps_original_subject():
    raw_doc = document(text=(
        "Write pytest tests for the existing calculator.add(a, b) function. "
        "from calculator import add. Do not redefine it."
    ))
    doc = BrowserTaskDocument.model_validate(raw_doc)

    async def complete(*args, **kwargs):
        return observation(shape="pytest", response_kind="code_solution")

    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction="", context="",
        browser_task_document=doc, provider="openai", model="safe/model",
        reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == "pytest"
    state = _new_state(observed, now_ms=1000, browser_task_document=doc)
    validation = _validation_input("answer", state=state, latest_correction="")
    assert validation.required_python_imported_calls == ("calculator.add",)


@pytest.mark.parametrize("task_text", [
    "Implement find_it(values) using the sample tests.",
    "Write a function find_it(values) that passes the tests.",
    "Complete find_it(values) based on the existing pytest examples.",
    "Напиши функцию find_it(values), используя примеры тестов.",
    "Реализуй find_it(values) по готовым тестам.",
    "Implement find_it(values).",
])
@pytest.mark.parametrize("with_document", [False, True])
@pytest.mark.parametrize("latest", [False, True], ids=["statement", "latest-correction"])
@pytest.mark.parametrize("shape", ["pytest", "function"])
async def test_first_requested_function_beats_later_reference_tests(task_text, with_document, latest, shape):
    # The provider may infer pytest from samples; the real intent consumer must correct it.
    raw = json.loads(observation(shape=shape, response_kind="analysis_findings"))
    raw["sources"][0]["text"] = task_text
    doc = BrowserTaskDocument.model_validate(document(text=task_text)) if with_document else None

    async def complete(*args, **kwargs):
        return json.dumps(raw, ensure_ascii=False)

    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction=task_text if latest else "", context="",
        browser_task_document=doc, provider="openai", model="safe/model",
        reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == "function"
    assert observed.response_kind == ScreenResponseKind.CODE_SOLUTION


@pytest.mark.parametrize("task_text,want_function", [
    ("Complete find_it(values) based on the existing pytest examples.", True),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete the function.", False),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete it.", False),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete find_it.", False),
    ("Complete find_it(values) based on the existing pytest examples. Do not complete other.helper.", True),
])
@pytest.mark.parametrize("with_document", [False, True])
async def test_completion_withdrawals_reach_real_observation(task_text, want_function, with_document):
    async def complete(*args, **kwargs):
        return observation(shape="pytest", response_kind="analysis_findings")

    doc = BrowserTaskDocument.model_validate(document(
        text="Implement find_it(values) using the sample tests.",
    )) if with_document else None
    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction=task_text, context="",
        browser_task_document=doc, provider="openai", model="safe/model",
        reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == ("function" if want_function else "pytest")
    assert observed.response_kind == (
        ScreenResponseKind.CODE_SOLUTION if want_function else ScreenResponseKind.ANALYSIS_FINDINGS
    )


@pytest.mark.parametrize("correction", [
    "No code, only theory.",
    "Do not implement find_it.",
    "Только анализ, без кода.",
    "Не реализуй find_it.",
    "Implement find_it(values) using the sample tests. Do not implement the function.",
    'Discuss the phrase "Implement find_it(values) using the sample tests.".',
])
@pytest.mark.parametrize("shape", ["pytest", "function", "class"])
async def test_guarded_latest_correction_blocks_browser_statement_promotion(correction, shape):
    doc = BrowserTaskDocument.model_validate(document(
        text="Implement find_it(values) using the sample tests.",
    ))

    async def complete(*args, **kwargs):
        return observation(shape=shape, response_kind="analysis_findings")

    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction=correction, context="",
        browser_task_document=doc, provider="openai", model="safe/model",
        reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == shape
    assert observed.response_kind == ScreenResponseKind.ANALYSIS_FINDINGS


@pytest.mark.parametrize("latest", [False, True], ids=["statement", "latest-correction"])
async def test_reference_tests_function_answer_reaches_validation_and_serialized_state(latest):
    task_text = "Implement find_it(values) using the sample tests."
    doc = document(text=task_text + " Each input contains exactly one integer with an odd count.")
    answer = (
        "Find the integer with an odd count.\n\n```python\n"
        "def find_it(values):\n"
        "    # Keep the supplied function signature.\n"
        "    return next(value for value in values if values.count(value) % 2)\n"
        "    # Select the integer occurring an odd number of times.\n```"
    )
    phases = []

    async def complete(*args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        if phases[-1] == "observation":
            raw = json.loads(observation(shape="pytest", response_kind="analysis_findings"))
            raw["sources"][0]["text"] = task_text
            return json.dumps(raw)
        return answer

    result = await run_screen_task_pipeline(
        previous_images=(), current_image=IMAGE, latest_correction=task_text if latest else "",
        context="", prior_solution_summary=None, task_action="new", task_state=None,
        browser_task_document=doc, provider="openai", model="safe/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert phases == ["observation", "answer"]
    assert state.requirements.python_shape.value == "function"
    assert state.response_kind == ScreenResponseKind.CODE_SOLUTION
    assert "def find_it(values):" in result.answer
    assert "LAST_SAMPLE_33" in state.browser_task_document.documents[2].text
    assert state.browser_task_document.documents[2].text == doc["documents"][2]["text"]
    assert state.browser_task_document == BrowserTaskDocument.model_validate(doc)
    assert validate_screen_answer(_validation_input(
        result.answer, state=state, latest_correction=task_text if latest else "",
    )).valid


async def test_explicit_calculator_pytest_answer_serializes_imported_subject_and_rejects_redefinition():
    task_text = "Write pytest tests for the existing calculator.add(a, b) function. Do not redefine it."
    doc = document(text=task_text)
    doc["documents"][1]["text"] = "from calculator import add\n"
    doc["documents"][2]["text"] = "assert add(2, 3) == 5\n# LAST_SAMPLE_33"
    answer = (
        "```python\nimport pytest\n# Import test tooling.\n"
        "from calculator import add\n# Import the existing subject.\n"
        "def test_add():\n    # Check the original function.\n"
        "    assert add(2, 3) == 5\n    # Keep the displayed sample.\n```"
    )
    phases = []

    async def complete(*args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        if phases[-1] == "observation":
            raw = json.loads(observation(shape="pytest", response_kind="analysis_findings"))
            raw.update(required_python_signatures=[], sources=[{
                "text": task_text, "kind": "task_text", "supersedes": None,
            }])
            return json.dumps(raw)
        return answer

    result = await run_screen_task_pipeline(
        previous_images=(), current_image=IMAGE, latest_correction=task_text, context="",
        prior_solution_summary=None, task_action="new", task_state=None,
        browser_task_document=doc, provider="openai", model="safe/model",
        max_tokens=4200, reasoning=None, now_ms=1000, complete=complete,
    )
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert phases == ["observation", "answer"]
    assert state.requirements.python_shape.value == "pytest"
    assert state.response_kind == ScreenResponseKind.CODE_SOLUTION
    validation = _validation_input(result.answer, state=state, latest_correction=task_text)
    assert validation.required_python_imported_calls == ("calculator.add",)
    assert validate_screen_answer(validation).valid
    redefined = result.answer.replace("```python\n", "```python\ndef add(a, b):\n    return a + b\n")
    rejected = validate_screen_answer(_validation_input(
        redefined, state=state, latest_correction=task_text,
    ))
    assert not rejected.valid
    assert ScreenAnswerIssueCode.PYTHON_TARGET_REQUIRED in rejected.issue_codes


@pytest.mark.asyncio
async def test_every_answer_profile_receives_full_browser_document():
    result, _ = await pipeline(document())
    state = deserialize_screen_task_state(result.serialized_task_state)
    marker = "LAST_SAMPLE_33"
    assert marker in _answer_prompt(state, "")
    checklist_requirements = state.requirements.model_copy(update={
        "requested_item_count": 3, "checklist_scope": ChecklistScope.TECHNICAL,
    })
    checklist_state = state.model_copy(update={"requirements": checklist_requirements})
    assert marker in _checklist_prompt(checklist_state, "")

    class CapturedPrompt(Exception):
        pass

    prompts = []

    async def complete(messages, *args, **kwargs):
        prompts.append(json.dumps(messages, ensure_ascii=False))
        raise CapturedPrompt

    for generate in (
        _generate_analysis_answer,
        _generate_direct_answer,
        _generate_execution_result,
    ):
        with pytest.raises(CapturedPrompt):
            await generate(
                state=state, latest_correction="", provider="openai",
                model="safe/model", max_tokens=4200, reasoning=None, complete=complete,
            )
    assert len(prompts) == 3
    assert all(marker in prompt for prompt in prompts)


@pytest.mark.asyncio
async def test_plain_python_function_prompt_does_not_require_sql_execution():
    result, _ = await pipeline(document())
    state = deserialize_screen_task_state(result.serialized_task_state)
    prompt = _answer_prompt(state, "")
    assert "Execute required SQL directly" not in prompt
    assert "straight-line target function" not in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("sql_backed", [False, True], ids=["generic", "sql"])
async def test_function_repair_guidance_follows_typed_sql_requirements(sql_backed):
    raw = json.loads(observation(response_kind="code_solution"))
    raw["required_python_signatures"] = ["def identity(value):"]
    if sql_backed:
        raw.update(required_python_signatures=["def lookup(conn, value):"],
                   required_sql_identifiers=["items", "id"],
                   required_sql_clauses=["select", "from", "where"],
                   required_sql_bound_ids=["id"], expected_sql_statement_kind="select")
    async def observe(*args, **kwargs):
        return json.dumps(raw)
    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction="", context="",
        provider="openai", model="safe/model", reasoning=None, complete=observe,
    )
    state = _new_state(observed, now_ms=1000)
    prompts = []
    class CapturedRepair(Exception):
        pass
    async def complete(messages, *args, **kwargs):
        prompts.append((kwargs["screen_workload_phase"], messages[-1]["content"]))
        if kwargs["screen_workload_phase"] == "repair":
            raise CapturedRepair
        return "```python\ndef broken(:\n```"
    with pytest.raises(CapturedRepair):
        await _generate_code_answer(
            state=state, latest_correction="", provider="openai", model="safe/model",
            max_tokens=4200, reasoning=None, complete=complete,
        )
    assert [phase for phase, _ in prompts] == ["answer", "repair"]
    repair = prompts[-1][1]
    assert ("single trusted execute result" in repair) is sql_backed
    assert ("positional placeholders" in repair) is sql_backed
    assert ("SQL dataflow straight-line" in repair) is sql_backed


@pytest.mark.asyncio
@pytest.mark.parametrize("correction,shape,expected,response_kind", [
    ("Create a Pydantic model Result with field value: int.", "class", "class", "code_solution"),
    ("Create a Python class Result with field value: int.", "class", "class", "code_solution"),
    ("Создай класс Result с полем value: int.", "class", "class", "code_solution"),
    ("Write pytest tests for find_it(values).", "pytest", "pytest", "code_solution"),
    ("", "class", "function", "code_solution"),
    ("Implement find_it(values).", "pytest", "function", "code_solution"),
    ("Create a Pydantic model Result in theory; only explain.", "class", "class", "analysis_findings"),
    ("Do not create a Pydantic model Result; implement find_it instead.", "class", "function", "code_solution"),
    ("Create a Pydantic model Result. Do not create the model; implement find_it instead.", "class", "function", "code_solution"),
    ('Discuss the phrase "Create a Pydantic model Result".', "class", "class", "analysis_findings"),
    ("Return full Python code for pytest tests. Tests are not required; implement find_it.", "pytest", "function", "code_solution"),
])
async def test_latest_supported_profile_over_implementation_document(correction, shape, expected, response_kind):
    async def complete(*args, **kwargs):
        return observation(shape=shape, response_kind=response_kind)
    observed = await _extract_observation(
        image=IMAGE, state=None, latest_correction=correction, context="",
        browser_task_document=BrowserTaskDocument.model_validate(document()),
        provider="openai", model="safe/model", reasoning=None, complete=complete,
    )
    assert observed.python_shape.value == expected
    assert observed.response_kind.value == response_kind


@pytest.mark.parametrize("change", [
    {"version": 2}, {"url": "file:///task"}, {"captureId": ""},
    {"tabId": -1}, {"revision": ""}, {"documents": []},
    {"extra": "forbidden"},
])
def test_invalid_browser_document_is_rejected_at_api_boundary(change):
    with pytest.raises(ValueError):
        ScreenAssistPayload(image=IMAGE, browser_task_document={**document(), **change})


def test_overbound_and_binary_browser_document_are_rejected_but_long_prose_is_valid():
    ScreenAssistPayload(image=IMAGE, browser_task_document=document())
    ScreenAssistPayload(image=IMAGE, browser_task_document=document(text="A" * 300))
    with pytest.raises(ValueError):
        ScreenAssistPayload(image=IMAGE, browser_task_document=document(text="x" * 120001))
    with pytest.raises(ValueError):
        ScreenAssistPayload(image=IMAGE, browser_task_document=document(text="data:image/png;base64,QUJD"))


@pytest.mark.parametrize("text", ["x" * 120_001, "data:image/png;base64,QUJD"],
                         ids=["oversize", "binary-data-url"])
def test_http_rejects_invalid_document_before_any_provider_call(client, monkeypatch, text):
    calls = []

    async def forbidden_complete(*args, **kwargs):
        calls.append((args, kwargs))
        raise AssertionError("provider must not see an invalid browser document")

    monkeypatch.setattr(provider_adapter, "complete", forbidden_complete)
    response = client.post("/chat/screen/stream", json={
        "image": IMAGE, "structuredScreen": True, "taskAction": "new",
        "browser_task_document": document(text=text),
    })
    assert response.status_code == 422
    assert calls == []
