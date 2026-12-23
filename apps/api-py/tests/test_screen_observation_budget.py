"""Bounded recovery against the real extractor, replacing only remote completion."""

from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from typing import Any

import pytest

from app.core.errors import AppError
from app.services.screen_task_pipeline import ScreenTaskPipelineError, _extract_observation

OVERVIEW = "data:image/png;base64,overview"
DETAIL = "data:image/png;base64,detail"


def observation() -> dict[str, Any]:
    # Literal fixture from test_alpha_ai_reliability._observation; last condition is independent.
    return {
        "task_kind": "other",
        "response_kind": "direct_answer",
        "correction_mode": "accumulate",
        "objective": "Определить идемпотентность",
        "public_contract": [],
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
        "code_language": "other",
        "python_shape": None,
        "expected_sql_statement_kind": None,
        "requested_item_count": None,
        "requested_item_count_explicit": False,
        "checklist_new_only": False,
        "checklist_scope": None,
        "visible_text": "Что такое идемпотентность? request_id=True is invalid",
        "findings": [{
            "claim": "Требуется определение",
            "evidence": "Что такое идемпотентность?",
            "kind": "requirement",
            "supersedes": None,
        }],
        "sources": [{
            "text": "Что такое идемпотентность? request_id=True is invalid",
            "kind": "task_text",
            "supersedes": None,
        }],
    }


async def extract(complete):
    return await _extract_observation(
        image=OVERVIEW, detail_images=[DETAIL], state=None,
        latest_correction="", context="", provider="openrouter", model="safe/model",
        reasoning=None, complete=complete,
    )


async def test_truncated_observation_recovers_with_same_images_and_last_condition():
    budgets = []
    images = []
    messages_seen = []
    payload = observation()

    async def complete(messages, *args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        messages_seen.append(deepcopy(messages))
        images.append([
            part["image_url"]["url"] for part in messages[1]["content"]
            if part["type"] == "image_url"
        ])
        if kwargs["max_tokens"] < 2211:
            raise AppError("Model output truncated", 502, "incomplete_response")
        return json.dumps(payload)

    result = await extract(complete)
    assert budgets == [1800, 4096]
    assert images == [[OVERVIEW, DETAIL], [OVERVIEW, DETAIL]]
    assert messages_seen[0] == messages_seen[1]
    assert "request_id=True is invalid" in result.sources[0].text


async def test_valid_first_observation_uses_one_normal_budget_call():
    budgets = []

    async def complete(*args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        return json.dumps(observation())

    result = await extract(complete)
    assert budgets == [1800]
    assert "request_id=True is invalid" in result.sources[0].text


async def test_twice_truncated_observation_fails_after_two_calls():
    budgets = []

    async def complete(*args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        raise AppError("Model output truncated", 502, "incomplete_response")

    with pytest.raises(ScreenTaskPipelineError) as caught:
        await extract(complete)
    assert caught.value.code == "invalid_screen_observation"
    assert caught.value.issue_codes == ("observation_truncated",)
    assert budgets == [1800, 4096]


@pytest.mark.parametrize("invalid_kind", ["json", "schema", "checked"])
async def test_invalid_observation_retry_keeps_normal_budget(invalid_kind):
    budgets = []
    invalid = observation()
    if invalid_kind == "schema":
        invalid.pop("task_kind")
    elif invalid_kind == "checked":
        invalid["objective"] = " "
    rejected = "not JSON" if invalid_kind == "json" else json.dumps(invalid)

    async def complete(messages, *args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        if len(budgets) == 1:
            return rejected
        assert rejected not in json.dumps(messages)
        return json.dumps(observation())

    result = await extract(complete)
    assert budgets == [1800, 1800]
    assert "request_id=True is invalid" in result.sources[0].text


@pytest.mark.parametrize(
    "invalid_kind,expected_codes",
    [
        ("json", ("observation_invalid_json",)),
        ("schema", ("observation_schema_invalid",)),
        ("checked", ("observation_inconsistent",)),
        ("type", ("observation_invalid_type",)),
    ],
)
async def test_terminal_observation_failures_keep_only_distinct_safe_categories(
    invalid_kind, expected_codes
):
    # Losing, misclassifying or duplicating terminal categories breaks diagnostics.
    budgets = []
    images = []
    invalid = observation()
    if invalid_kind == "schema":
        invalid.pop("task_kind")
    elif invalid_kind == "checked":
        invalid["objective"] = " "
    rejected = json.dumps(invalid)
    if invalid_kind == "json":
        rejected = "not JSON PRIVATE"
    elif invalid_kind == "type":
        rejected = b"PRIVATE"

    async def complete(messages, *args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        images.append([
            part["image_url"]["url"] for part in messages[1]["content"]
            if part["type"] == "image_url"
        ])
        assert "PRIVATE" not in json.dumps(messages)
        return rejected

    with pytest.raises(ScreenTaskPipelineError) as caught:
        await extract(complete)
    assert caught.value.code == "invalid_screen_observation"
    assert caught.value.issue_codes == expected_codes
    assert "PRIVATE" not in str(caught.value)
    assert caught.value.__cause__ is not None
    assert budgets == [1800, 1800]
    assert images == [[OVERVIEW, DETAIL], [OVERVIEW, DETAIL]]


async def test_none_completion_attribute_error_propagates_without_retry():
    # None is outside the current parser catches; diagnostics must not widen them.
    budgets = []

    async def complete(*args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        return None

    with pytest.raises(AttributeError):
        await extract(complete)
    assert budgets == [1800]


async def test_terminal_mixed_observation_failures_keep_categories_in_encounter_order():
    budgets = []
    images = []

    async def complete(messages, *args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        images.append([
            part["image_url"]["url"] for part in messages[1]["content"]
            if part["type"] == "image_url"
        ])
        assert "PRIVATE" not in json.dumps(messages)
        if len(budgets) == 1:
            raise AppError("PRIVATE", 502, "incomplete_response")
        if len(budgets) == 2:
            return "not JSON PRIVATE"
        raise AssertionError("A third extraction call is forbidden")

    with pytest.raises(ScreenTaskPipelineError) as caught:
        await extract(complete)
    assert caught.value.code == "invalid_screen_observation"
    assert caught.value.issue_codes == ("observation_truncated", "observation_invalid_json")
    assert "PRIVATE" not in str(caught.value)
    assert budgets == [1800, 4096]
    assert images == [[OVERVIEW, DETAIL], [OVERVIEW, DETAIL]]


async def test_invalid_recovery_reply_never_makes_a_third_call():
    budgets = []

    async def complete(*args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        if len(budgets) == 1:
            raise AppError("Model output truncated", 502, "incomplete_response")
        if len(budgets) == 2:
            return "{}"
        raise AssertionError("A third extraction call is forbidden")

    with pytest.raises(ScreenTaskPipelineError) as caught:
        await extract(complete)
    assert caught.value.code == "invalid_screen_observation"
    assert caught.value.issue_codes == ("observation_truncated", "observation_schema_invalid")
    assert budgets == [1800, 4096]


@pytest.mark.parametrize("code", ["invalid_api_key", "insufficient_credits", "provider_timeout"])
async def test_non_incomplete_provider_failure_propagates_unchanged(code):
    budgets = []
    failure = AppError("Provider failed", 502, code)

    async def complete(*args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        raise failure

    with pytest.raises(AppError) as caught:
        await extract(complete)
    assert caught.value is failure
    assert budgets == [1800]


async def test_cancellation_propagates_without_retry():
    budgets = []
    failure = asyncio.CancelledError()

    async def complete(*args, **kwargs):
        budgets.append(kwargs["max_tokens"])
        raise failure

    with pytest.raises(asyncio.CancelledError) as caught:
        await extract(complete)
    assert caught.value is failure
    assert budgets == [1800]
