from __future__ import annotations

import json
from pathlib import Path

import pytest
from test_python_delivery_literals_pydantic import (
    PRESENTED_COMMENT_LAYOUT,
    assert_presented_code_equivalent,
)

from app.services.screen_answer_validator import validate_screen_answer
from app.services.screen_task_pipeline import (
    ScreenTaskPipelineError,
    _validation_input,
    run_screen_task_pipeline,
)
from app.services.screen_task_state import deserialize_screen_task_state

_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "screen_python_module_draft_replay.json").read_text(
        encoding="utf-8"
    )
)


def _observation(shape: str, language: str = "python") -> str:
    value = dict(_FIXTURE["observation"])
    value.update(
        python_shape=shape if language == "python" else None,
        code_language=language,
        objective="Написать тесты для calculator.add(a, b)" if shape == "pytest" else value["objective"],
        required_python_calls=["pytest.raises"] if shape == "pytest" else value["required_python_calls"],
        required_literals=["2", "3", "5", "TypeError"] if shape == "pytest" else value["required_literals"],
    )
    if language == "sql":
        value.update(
            objective="Выбрать идентификатор из items",
            required_python_calls=[],
            required_literals=[],
            required_sql_identifiers=["items"],
            expected_sql_statement_kind="select",
        )
    if shape == "function":
        value.update(
            objective="Написать функцию identity(value)",
            required_python_calls=[],
            required_literals=[],
            required_python_signatures=["def identity(value):"],
        )
    return json.dumps(value, ensure_ascii=False)


def _draft(code: str, explanation: str = "Проверить решение.") -> str:
    return json.dumps({"explanation": explanation, "code": code}, ensure_ascii=False)


def _valid_class_code() -> str:
    code = _FIXTURE["last_candidate"].split("```python\n", 1)[1].rsplit("\n```", 1)[0]
    return code + (
        "\nassert req.customer_name == 'Анна'\n"
        "# Проверить удаление внешних пробелов имени.\n"
        "assert req.city == 'Томск'\n"
        "# Проверить удаление внешних пробелов города.\n"
        "assert req.address == 'Улица Ленина 10'\n"
        "# Проверить адрес, сохранив внутренние пробелы."
    )


async def _run(
    replies: list[str], *, shape: str = "class", language: str = "python",
    phases_sink: list[str] | None = None,
    provider: str = "openai", model: str = "fixture/model",
):
    phases: list[str] = phases_sink if phases_sink is not None else []
    calls: list[dict] = []
    responses = iter([_observation(shape, language), *replies, *([replies[-1]] * (3 - len(replies)))])

    async def complete(messages, provider, model, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        calls.append({"messages": messages, **kwargs})
        return next(responses)

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/png;base64,bW9kdWxlLWRyYWZ0",
        latest_correction="",
        context="",
        prior_solution_summary=None,
        task_action="new",
        task_state=None,
        provider=provider,
        model=model,
        max_tokens=4200,
        reasoning={"effort": "medium"},
        now_ms=1_000,
        complete=complete,
    )
    return result, phases, calls


@pytest.mark.asyncio
async def test_pytest_json_draft_renders_one_valid_complete_module() -> None:
    code = (
        "import pytest\n# Импортировать pytest.\n"
        "from calculator import add\n# Импортировать функцию.\n"
        "def test_add():\n    assert add(2, 3) == 5\n    # Проверить сумму.\n"
        "def test_invalid():\n    with pytest.raises(TypeError):\n        add('3', 2)"
    )
    result, phases, calls = await _run([_draft(code)], shape="pytest")
    assert result.answer == f"Проверить решение.\n\n```python\n{code}\n```"
    assert result.answer.count("```") == 2
    assert "from calculator import add" in result.answer
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert validate_screen_answer(_validation_input(result.answer, state=state, latest_correction="")).valid
    assert phases == ["observation", "answer"]
    answer_format = calls[1]["response_format"]
    assert answer_format["type"] == "json_schema"
    assert answer_format["json_schema"]["name"] == "screen_python_module"
    assert answer_format["json_schema"]["strict"] is True
    schema = answer_format["json_schema"]["schema"]
    assert set(schema["required"]) == {"explanation", "code"}
    assert schema["additionalProperties"] is False
    assert schema["properties"]["explanation"]["maxLength"] == 1200
    assert schema["properties"]["code"]["maxLength"] == 32000


@pytest.mark.asyncio
async def test_saved_trimmed_output_repair_carries_exact_missing_obligations() -> None:
    original = _FIXTURE["last_candidate"]
    corrected_code = _valid_class_code()
    result, phases, calls = await _run([original, _draft(corrected_code)])
    assert phases == ["observation", "answer", "repair"]
    assert result.answer.count("```") == 2
    assert "customer_name=' Анна '" in result.answer
    assert "city=' Томск '" in result.answer
    assert "address=' Улица Ленина 10 '" in result.answer
    assert "assert req.customer_name == 'Анна'" in result.answer
    assert "assert req.city == 'Томск'" in result.answer
    assert "assert req.address == 'Улица Ленина 10'" in result.answer
    prompt = calls[2]["messages"][1]["content"]
    obligations = json.loads(
        prompt.split("Missing stable obligations (JSON): ", 1)[1].split(". Return only", 1)[0]
    )
    assert obligations["required-literal-6"]["literals"] == ["Анна"]
    assert obligations["required-literal-7"]["literals"] == ["Томск"]
    assert obligations["required-literal-8"]["literals"] == ["Улица Ленина 10"]
    assert "required-literal-1" not in obligations


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "invalid",
    [
        '{"explanation": "ok", "code": 3}',
        '{"explanation": "ok", "code": "pass", "extra": 1}',
        _draft("pass", "   "),
        _draft("   "),
        _draft("pass", "x" * 1201),
        _draft("x" * 32001),
        _draft("```python\npass\n```"),
        _draft("pass", "```bad```"),
        '{"explanation": "ok", "code":',
    ],
)
async def test_invalid_json_drafts_exhaust_three_generations(invalid: str) -> None:
    phases: list[str] = []
    with pytest.raises(ScreenTaskPipelineError) as error:
        await _run([invalid] * 3, phases_sink=phases)
    assert error.value.code == "invalid_screen_answer"
    assert phases == ["observation", "answer", "repair", "repair"]


@pytest.mark.asyncio
async def test_changed_required_literal_and_missing_import_remain_rejected() -> None:
    base = _valid_class_code()
    accepted, _, _ = await _run([_draft(base)])
    state = deserialize_screen_task_state(accepted.serialized_task_state)
    assert validate_screen_answer(
        _validation_input(accepted.answer, state=state, latest_correction="")
    ).valid
    for changed, expected_code, missing_id in (
        (base.replace("request_id=7", "request_id=8"), "required_coverage_missing", "required-literal-1"),
        (base.replace("StringConstraints, field_validator", "StringConstraints"), "python_binding_missing", None),
    ):
        assert changed != base
        candidate = f"Проверить решение.\n\n```python\n{changed}\n```"
        validation = validate_screen_answer(
            _validation_input(candidate, state=state, latest_correction="")
        )
        assert not validation.valid
        assert expected_code in [code.value for code in validation.issue_codes]
        if missing_id is not None:
            assert missing_id in validation.missing_stable_ids
        else:
            assert "required-literal-1" not in validation.missing_stable_ids
        with pytest.raises(ScreenTaskPipelineError) as error:
            await _run([_draft(changed)] * 3)
        assert error.value.code == "invalid_screen_answer"
        assert expected_code in error.value.issue_codes


@pytest.mark.asyncio
async def test_final_retry_receives_second_failure_obligations_without_stale_ids() -> None:
    base = _valid_class_code()
    second = base.replace("request_id=7", "request_id=8")
    result, phases, calls = await _run(
        [_FIXTURE["last_candidate"], _draft(second), _draft(base)]
    )
    assert result.answer.count("```") == 2
    assert phases == ["observation", "answer", "repair", "repair"]
    first_prompt = calls[2]["messages"][1]["content"]
    assert '"required-literal-6"' in first_prompt
    assert '"required-literal-1"' not in first_prompt
    final_prompt = calls[3]["messages"][1]["content"]
    assert "fresh independent final answer" in final_prompt
    assert '"required-literal-1"' in final_prompt
    assert '"literals":["7"]' in final_prompt
    assert '"required-literal-6"' not in final_prompt


@pytest.mark.asyncio
async def test_legacy_valid_markdown_preserves_code_with_presented_comments() -> None:
    code = _FIXTURE["last_candidate"].split("```python\n", 1)[1].rsplit("\n```", 1)[0]
    code += "\nassert req.customer_name == 'Анна'\nassert req.city == 'Томск'\nassert req.address == 'Улица Ленина 10'"
    legacy = f"Проверить модель.\n\n```python\n{code}\n```"
    result, phases, _ = await _run([legacy])
    expected = PRESENTED_COMMENT_LAYOUT["legacy_delivery_module"]
    assert result.answer == expected
    assert_presented_code_equivalent(legacy, expected, result.answer)
    assert phases == ["observation", "answer"]


@pytest.mark.asyncio
async def test_all_module_generation_prompts_use_one_wire_format_without_fence_conflicts() -> None:
    # The provider boundary must not ask for a JSON code string and a fenced
    # block simultaneously, including repairs derived from the same state.
    result, phases, calls = await _run(["incomplete", "incomplete", _draft(_valid_class_code())])
    assert phases == ["observation", "answer", "repair", "repair"]
    assert result.answer.count("```") == 2
    for call in calls[1:]:
        prompt = "\n".join(message["content"] for message in call["messages"])
        assert "Keep comments inside the fenced code block" not in prompt
        assert "one complete" in prompt
        assert "Russian comment" in prompt


@pytest.mark.asyncio
async def test_repeated_comment_output_never_becomes_a_complete_module() -> None:
    invalid = _draft("# Проверить модель.\n" * 600)
    with pytest.raises(ScreenTaskPipelineError) as error:
        await _run([invalid] * 3)
    assert "python_target_required" in error.value.issue_codes


@pytest.mark.asyncio
@pytest.mark.parametrize('platform', ['win32', 'darwin'])
@pytest.mark.parametrize("channel,provider,model,endpoint,gateway,byok,unconstrained", [
    ("alpha", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "", True, True),
    ("dev", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "", True, False),
    ("stable", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "", True, True),
    ("stable", "openrouter", "other/model", "https://openrouter.ai/api/v1", "", True, False),
    ("stable", "openai", "deepseek/deepseek-v4.1-flash", "https://api.openai.com/v1", "", True, False),
    ("stable", "openrouter", "deepseek/deepseek-v4.1-flash", "https://compatible.example.test/v1", "", True, False),
    ("stable", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "https://skill-cue.ru/v1", False, False),
    ("alpha", "openrouter", "other/model", "https://openrouter.ai/api/v1", "", True, False),
    ("alpha", "openai", "deepseek/deepseek-v4.1-flash", "https://api.openai.com/v1", "", True, False),
    ("alpha", "openrouter", "deepseek/deepseek-v4.1-flash", "https://compatible.example.test/v1", "", True, False),
    ("alpha", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "https://skill-cue.ru/v1", True, True),
    ("alpha", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "https://skill-cue.ru/v1", False, False),
    ("alpha", "openrouter", "deepseek/deepseek-v4.1-flash", "https://openrouter.ai/api/v1", "", False, False),
])
async def test_measured_alpha_direct_model_format_policy_preserves_local_admission(
    monkeypatch, platform, channel, provider, model, endpoint, gateway, byok, unconstrained,
):
    from types import SimpleNamespace

    from app.services import provider_adapter

    import sys
    monkeypatch.setattr(sys, 'platform', platform)
    monkeypatch.setenv("SKILLCUE_BUILD_CHANNEL", channel)
    monkeypatch.setattr(provider_adapter, "_base_url", lambda _: endpoint)
    monkeypatch.setattr(provider_adapter, "get_settings", lambda: SimpleNamespace(skillcue_gateway_url=gateway))
    monkeypatch.setattr(provider_adapter.secrets, "get_secret", lambda _: "fixture-byok" if byok else "")
    license_calls = []

    async def fixture_license():
        license_calls.append(True)
        return "fixture-license"

    monkeypatch.setattr(provider_adapter, "_gateway_license_key", fixture_license)
    result, phases, calls = await _run(
        [_draft(_valid_class_code())], provider=provider, model=model,
    )
    assert phases == ["observation", "answer"]
    assert result.answer.count("```") == 2
    assert ("response_format" not in calls[1]) is unconstrained
    assert calls[0]["response_format"]["type"] == "json_schema"
    for bad in [_draft("# Проверить модель.\n" * 600), '{"explanation": "ok", "code":']:
        with pytest.raises(ScreenTaskPipelineError) as error:
            await _run([bad] * 3, provider=provider, model=model)
        assert error.value.code == "invalid_screen_answer"
    assert license_calls == []
    if gateway:
        resolved_provider, resolved_url, _ = await provider_adapter._resolve(provider)
        assert resolved_provider == "openrouter"
        assert resolved_url == ("https://openrouter.ai/api/v1" if byok else "https://skill-cue.ru/v1")
        assert len(license_calls) == (0 if byok else 1)


@pytest.mark.asyncio
async def test_alpha_module_format_survives_outer_final_only_recovery(monkeypatch):
    import ast
    from types import SimpleNamespace

    from test_python_delivery_literals_pydantic import SAVED_PYTEST_OBSERVATION

    from app.core.errors import AppError
    from app.services import provider_adapter

    monkeypatch.setenv("SKILLCUE_BUILD_CHANNEL", "alpha")
    monkeypatch.setattr(provider_adapter, "_base_url", lambda _: "https://openrouter.ai/api/v1")
    monkeypatch.setattr(provider_adapter, "get_settings", lambda: SimpleNamespace(skillcue_gateway_url=""))
    monkeypatch.setattr(provider_adapter.secrets, "get_secret", lambda _: "fixture-byok")
    code = (
        "import pytest\nfrom calculator import add\n"
        "@pytest.mark.parametrize('a,b,expected', [(2,3,5),(-4,1,-3),(1.25,2.5,pytest.approx(3.75))])\n"
        "def test_add(a,b,expected):\n    assert add(a,b)==expected\n"
        "def test_invalid():\n    with pytest.raises(TypeError):\n        add('3',2)"
    )
    calls = []

    async def complete(messages, provider, model, **kwargs):
        calls.append({"messages": messages, "provider": provider, "model": model, **kwargs})
        if kwargs["screen_workload_phase"] == "observation":
            return SAVED_PYTEST_OBSERVATION
        if len(calls) == 2:
            raise AppError("PRIVATE incomplete candidate must never be promoted", 502, "incomplete_response")
        return _draft(code, "Проверить сумму, дробный результат и ошибку типа.")

    result = await run_screen_task_pipeline(
        previous_images=(), current_image="data:image/png;base64,Y2FsY3VsYXRvcg==",
        latest_correction="", context="", prior_solution_summary=None, task_action="new",
        task_state=None, provider="openrouter", model="deepseek/deepseek-v4.1-flash",
        max_tokens=4200, reasoning={"effort": "medium", "exclude": True},
        now_ms=1000, complete=complete,
    )
    assert [call["screen_workload_phase"] for call in calls] == ["observation", "answer", "answer"]
    assert calls[0]["response_format"]["type"] == "json_schema"
    assert all("response_format" not in call for call in calls[1:])
    assert calls[2]["reasoning"] == {"enabled": False, "exclude": True}
    assert calls[2]["messages"] == calls[1]["messages"]
    assert calls[2]["max_tokens"] == calls[1]["max_tokens"] == 4200
    assert "PRIVATE incomplete" not in result.answer
    assert "PRIVATE incomplete" not in result.serialized_task_state
    state = deserialize_screen_task_state(result.serialized_task_state)
    assert validate_screen_answer(_validation_input(result.answer, state=state, latest_correction="")).valid
    assert result.answer == f"Проверить сумму, дробный результат и ошибку типа.\n\n```python\n{code}\n```"
    tree = ast.parse(code)
    assert any(isinstance(node, ast.ImportFrom) and node.module == "calculator"
               and any(alias.name == "add" for alias in node.names) for node in ast.walk(tree))
    assert not any(isinstance(node, ast.FunctionDef) and node.name == "add" for node in ast.walk(tree))
    assert any(isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "add"
               and len(node.args) == 2 and isinstance(node.args[0], ast.Constant) and node.args[0].value == "3"
               and isinstance(node.args[1], ast.Constant) and node.args[1].value == 2 for node in ast.walk(tree))
    assert any(isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "raises"
               and len(node.args) == 1 and isinstance(node.args[0], ast.Name) and node.args[0].id == "TypeError"
               for node in ast.walk(tree))


@pytest.mark.asyncio
@pytest.mark.parametrize("shape,language,answer", [
    ("function", "python", "Вернуть значение.\n\n```python\ndef identity(value):\n    return value\n```"),
    ("class", "sql", "Выбрать идентификатор.\n\n```sql\nSELECT id FROM items;\n```"),
])
async def test_unstructured_function_and_sql_controls(shape: str, language: str, answer: str) -> None:
    result, phases, calls = await _run([answer], shape=shape, language=language)
    assert result.answer == answer
    assert phases == ["observation", "answer"]
    assert "response_format" not in calls[1]
