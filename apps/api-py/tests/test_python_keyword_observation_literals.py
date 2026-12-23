"""Saved public replay and conservative displayed keyword literal regressions."""

import json
from pathlib import Path

import pytest

from app.services.python_screen_profiles import ground_profile_requirements
from app.services.screen_answer_validator import (
    ScreenAnswerValidationInput,
    StableCoverageRequirement,
    validate_screen_answer,
)
from app.services.screen_task_pipeline import run_screen_task_pipeline
from app.services.screen_task_state import deserialize_screen_task_state

FIXTURE = Path(__file__).parent / "fixtures" / "screen_long_pydantic_keyword_replay.json"
SAVED = json.loads(FIXTURE.read_text(encoding="utf-8"))
EXAMPLES = (
    "request_id=7",
    "customer_name=' Анна '",
    "city=' Томск '",
    "address=' Улица Ленина 10 '",
    "package_count=2",
    "weight_kg=4.5",
    "service='Express'",
)
SCALARS = ("7", "' Анна '", "' Томск '", "' Улица Ленина 10 '", "2", "4.5", "'Express'")


def grounded(example: str, task: str, *, shape: str = "class") -> list[str]:
    return ground_profile_requirements(
        shape=shape, task_text=task, signatures=[], calls=[], literals=[example]
    )[2]


@pytest.mark.parametrize("example,task,want", [
    ("request_id=7", "Example DeliveryRequest(request_id=7).", ["7"]),
    ("weight_kg=4.5", "Example weight_kg = 4.5.", ["4.5"]),
    ("city=' Томск '", 'Example city=" Томск ".', ["' Томск '"]),
    ("delta=-2.5", "Example delta=-2.5.", ["-2.5"]),
    ("delta=+2", "Example delta=+2.", ["2"]),
    ("flag=True", "Example flag=True.", ["True"]),
    ("comment=None", "Example comment=None.", ["None"]),
    ("payload=b'ABC'", "Example payload=b'ABC'.", ["b'ABC'"]),
])
def test_displayed_keyword_values_are_scalar_facts(example, task, want):
    assert grounded(example, task) == want


@pytest.mark.parametrize("shape,code", [
    ("class", "class Example:\n    request_id = 7"),
    ("pytest", "def test_example():\n    assert request_id == 7"),
])
def test_displayed_keyword_scalar_is_validated_in_both_profiles(shape, code):
    facts = grounded("request_id=7", "Example request_id=7.", shape=shape)
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=f"Example.\n\n```python\n{code}\n```",
        python_shape=shape,
        visible_literals=tuple(facts),
        stable_requirements=(StableCoverageRequirement(stable_id="example", literals=tuple(facts)),),
    ))
    assert result.valid, result.issue_codes
    assert result.covered_stable_ids == ("example",)


@pytest.mark.parametrize("example,task", [
    ("request_id=7", "Example other_request_id=7."),
    ("request_id=7", "Example request_id=7.0."),
    ("request_id=7", "Example request_id=7.e2."),
    ("request_id=7", "Example request_id=7.E-2."),
    ("city=' Томск '", "Example city='Томск'."),
    ("request_id=7", "Use string 'request_id=7'."),
    ("request_id=7", "Use string 'request_id=7'; then request_id=7."),
    ("request_id=7", "Use raw string r'prefix request_id=7 suffix'."),
    ("request_id=7", 'Use raw bytes br"prefix request_id=7 suffix".'),
    ("request_id=7", 'Use string "prefix request_id=7 suffix".'),
    ("a=other=7", "Example a=other=7."),
    ("a,b=7,8", "Example a,b=7,8."),
    ("obj.a=7", "Example obj.a=7."),
    ("a: int=7", "Example a: int=7."),
    ("a=call()", "Example a=call()."),
    ("a=2+3", "Example a=2+3."),
    ("a=f'{7}'", "Example a=f'{7}'."),
    ("a=", "Example a=."),
    ("a=7; b=8", "Example a=7; b=8."),
    ("a=" + "1" * 512, "Example a=" + "1" * 512 + "."),
])
def test_unrelated_quoted_unsupported_or_oversize_examples_keep_legacy(example, task):
    assert grounded(example, task) == [example]


@pytest.mark.parametrize("quote", ['"', "'"])
def test_triple_quoted_keyword_region_is_data_but_later_real_example_grounds(quote):
    quoted = f"Use string {quote * 3}prefix {quote} word request_id=7 suffix{quote * 3}."
    assert grounded("request_id=7", quoted) == ["request_id=7"]
    assert grounded("request_id=7", quoted + " Example request_id=7.") == ["7"]


def test_whole_quoted_keyword_literal_remains_a_string():
    assert grounded("'request_id=7'", "Use string 'request_id=7'.") == ["'request_id=7'"]


@pytest.mark.parametrize("example,task,source,missing", [
    ("delta=-2.5", "Example delta=-2.5.", "delta = '-2.5'", "-2.5"),
    ("flag=True", "Example flag=True.", "flag = 'True'", "True"),
])
def test_signed_number_and_bool_are_not_satisfied_by_strings(example, task, source, missing):
    facts = grounded(example, task)
    assert facts == [missing]
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=f"Example.\n\n```python\nclass Example:\n    {source}\n```",
        python_shape="class", visible_literals=tuple(facts),
        stable_requirements=(StableCoverageRequirement(stable_id="example", literals=tuple(facts)),),
    ))
    assert "visible_literal_missing" in result.issue_codes
    assert result.missing_stable_ids == ("example",)


def test_saved_observation_has_exact_displayed_examples():
    assert tuple(json.loads(SAVED["observation"])["required_literals"]) == EXAMPLES


async def test_saved_correct_answer_passes_real_pipeline_without_repair():
    phases: list[str] = []
    replies = iter((SAVED["observation"], SAVED["final_answer"]))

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
    assert result.answer == SAVED["final_answer"]
    assert phases == ["observation", "answer"]
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert state.requirements.required_literals == SCALARS


@pytest.mark.parametrize("mutation,missing", [
    ({"request_id=7": "request_id=8"}, "7"),
    ({"package_count=2": "package_count=3", "min_length=2": "min_length=3"}, "2"),
    ({"city=' Томск '": "city=' Омск '"}, "' Томск '"),
    ({"request_id=7": "request_id='7'", "weight_kg=4.5": "weight_kg='4.5'"}, "7"),
])
def test_wrong_missing_or_stringified_saved_example_fails_validator(mutation, missing):
    answer = SAVED["final_answer"]
    for source, replacement in mutation.items():
        assert source in answer
        answer = answer.replace(source, replacement)
    result = validate_screen_answer(ScreenAnswerValidationInput(
        answer=answer, python_shape="class", visible_literals=SCALARS,
        stable_requirements=(StableCoverageRequirement(stable_id="examples", literals=SCALARS),),
    ))
    assert "visible_literal_missing" in result.issue_codes
    assert "examples" in result.missing_stable_ids, missing
