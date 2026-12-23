import json
from pathlib import Path

import pytest

from app.services.screen_answer_validator import (
    ScreenAnswerIssueCode,
    ScreenAnswerValidationInput,
    ScreenAnswerValidationResult,
    validate_screen_answer,
)
from app.services.screen_task_pipeline import ScreenTaskPipelineError, run_screen_task_pipeline

FIXTURES = Path(__file__).parent / "fixtures"
REPLAY = json.loads(
    (FIXTURES / "screen_python_repair_feedback_replay.json").read_text(encoding="utf-8")
)
VALID = json.loads(
    (FIXTURES / "screen_pydantic_source_contract_replay.json").read_text(encoding="utf-8")
)["hand_derived_valid"]["answer"]


async def _run(final):
    requests = []
    phases = []

    async def complete(messages, provider, model, **kwargs):
        phase = kwargs["screen_workload_phase"]
        phases.append(phase)
        if phase == "observation":
            return REPLAY["raw_observation"]
        requests.append(messages[-1]["content"])
        return [REPLAY["raw_answer"], REPLAY["raw_repair"], final][len(requests) - 1]

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/png;base64,cHVibGlj",
        latest_correction="",
        context="",
        prior_solution_summary=None,
        task_action="new",
        task_state=None,
        provider="openai",
        model="fixture/model",
        max_tokens=4200,
        reasoning=None,
        now_ms=1000,
        complete=complete,
    )
    return result, requests, phases


async def test_concrete_evidence_reaches_both_bounded_module_repairs():
    result, requests, phases = await _run(VALID)
    assert result.answer == VALID
    assert phases == ["observation", "answer", "repair", "repair"]
    assert "PYTHON REPAIR EVIDENCE (JSON):\n" in requests[1]
    evidence1 = json.JSONDecoder().raw_decode(
        requests[1].split("PYTHON REPAIR EVIDENCE (JSON):\n", 1)[1]
    )[0]
    evidence2 = json.JSONDecoder().raw_decode(
        requests[2].split("PYTHON REPAIR EVIDENCE (JSON):\n", 1)[1]
    )[0]
    assert evidence1["current"]["syntax_error"]["line"] == 122
    assert evidence1["current"]["allowed_external_dependencies"] == ["pydantic", "typing"]
    assert evidence1["prior"] == []
    assert evidence2["prior"][0]["syntax_error"]["line"] == 122
    assert evidence2["current"]["syntax_error"]["line"] == 94
    assert "INVALID DRAFT:" not in requests[1]


async def test_forbidden_final_draft_still_rejected():
    with pytest.raises(ScreenTaskPipelineError) as error:
        await _run(REPLAY["raw_fresh_answer"])
    assert "python_dependency_not_allowed" in error.value.issue_codes


def _feedback(code, policy=None, **kwargs):
    from app.services.python_repair_feedback import build_python_repair_feedback

    data = ScreenAnswerValidationInput(
        answer=f"```python\n{code}\n```",
        python_shape="class",
        allowed_python_dependencies=policy,
        **kwargs,
    )
    return build_python_repair_feedback(data, validate_screen_answer(data))


def test_syntax_location_and_policy_are_literal_diagnostics():
    value = _feedback("class A:\n    except:", ("pydantic", "typing"))
    assert value["syntax_error"] == {"line": 2, "column": 5, "message": "invalid syntax"}
    assert value["allowed_external_dependencies"] == ["pydantic", "typing"]
    assert "allowed_external_dependencies" not in _feedback("class A:\n    except:")
    assert _feedback("class A:\n    except:", ())["allowed_external_dependencies"] == []


def test_dependency_roots_ignore_stdlib_allowed_strings_and_comments():
    value = _feedback(
        "import os, typing_extensions\nfrom .local import X\n"
        "from forbidden.child import Y\n# import fake\n"
        'text = "import fake"\nclass A: pass',
        ("pydantic",),
    )
    assert value["forbidden_imports"] == [
        {"root": "typing_extensions", "line": 1},
        {"root": ".local", "line": 2},
        {"root": "forbidden", "line": 3},
    ]
    assert "syntax_error" not in value
    allowed = _feedback("import typing_extensions\nclass A: pass", ("typing_extensions",))
    assert "forbidden_imports" not in allowed
    assert "forbidden_imports" not in _feedback("import forbidden\nclass A: pass")


def test_import_omission_preserves_actual_roots():
    value = _feedback("\n".join(f"import denied{i}" for i in range(19)) + "\nclass A: pass", ())
    assert len(value["forbidden_imports"]) == 16
    assert value["forbidden_imports"][0] == {"root": "denied0", "line": 1}
    assert value["forbidden_imports_omitted"] == 3
    value = _feedback("import " + "x" * 129 + "\nclass A: pass", ())
    assert value["forbidden_imports"] == []
    assert value["forbidden_imports_omitted"] == 1


def test_invalid_shape_and_resources_do_not_fabricate_diagnostics():
    from app.services.python_repair_feedback import build_python_repair_feedback

    for answer in ["```python\nclass A:", "x" * 65537]:
        data = ScreenAnswerValidationInput(
            answer=answer, python_shape="class", allowed_python_dependencies=()
        )
        value = build_python_repair_feedback(data, validate_screen_answer(data))
        assert "syntax_error" not in value
        assert "forbidden_imports" not in value
    oversized = _feedback("x=1\n" * 5100, ())
    assert "forbidden_imports" not in oversized
    assert "syntax_error" not in oversized
    for code in [ScreenAnswerIssueCode.INVALID_INPUT, ScreenAnswerIssueCode.INPUT_TOO_LARGE]:
        data = ScreenAnswerValidationInput(
            answer="```python\nexcept:\n```", python_shape="class", allowed_python_dependencies=()
        )
        result = ScreenAnswerValidationResult(False, (), _issue_codes=(code,))
        assert build_python_repair_feedback(data, result) == {"issue_codes": [code.value]}


def test_valid_nonpython_function_and_pytest_controls():
    from app.services.python_repair_feedback import build_python_repair_feedback

    assert _feedback("class A: pass") == {}
    for language, shape in [("sql", "class"), ("python", "function")]:
        data = ScreenAnswerValidationInput(answer="bad", code_language=language, python_shape=shape)
        assert build_python_repair_feedback(data, validate_screen_answer(data)) == {}
    data = ScreenAnswerValidationInput(answer="```python\ndef test_a(:\n```", python_shape="pytest")
    value = build_python_repair_feedback(data, validate_screen_answer(data))
    assert value["syntax_error"]["line"] == 1
    assert len(json.dumps(value, ensure_ascii=False)) <= 8192


@pytest.mark.parametrize("error", [ValueError, MemoryError, RecursionError])
def test_parse_resource_failures_leave_only_known_diagnostics(monkeypatch, error):
    from app.services import python_repair_feedback

    data = ScreenAnswerValidationInput(answer="```python\nclass A: pass\n```", python_shape="class")
    result = ScreenAnswerValidationResult(
        False, (), _issue_codes=(ScreenAnswerIssueCode.PYTHON_SYNTAX_INVALID,)
    )

    def fail_parse(*args, **kwargs):
        raise error()

    monkeypatch.setattr(python_repair_feedback.ast, "parse", fail_parse)
    assert python_repair_feedback.build_python_repair_feedback(data, result) == {
        "issue_codes": ["python_syntax_invalid"],
    }
