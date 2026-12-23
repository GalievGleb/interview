"""Production route/pipeline regressions; only remote provider boundaries are replaced."""

from __future__ import annotations

import json

import httpx
import pytest

from app.core.errors import AppError
from app.db.models import ApiUsage, InterviewSession
from app.routers import chat as chat_router
from app.services import provider_adapter
from app.services.screen_task_pipeline import (
    ScreenTaskPipelineError,
    _extract_observation,
    _ground_sql_observation,
    _ScreenObservation,
    run_screen_task_pipeline,
)

CODE = "```python\ndef square(value):  # Вычислить квадрат\n    return value * value  # Вернуть результат\n```"


def _events(response):
    return [
        json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")
    ]


@pytest.mark.usefixtures("signed_account")
def test_structured_screen_terminal_extraction_exposes_only_safe_categories(client, monkeypatch):
    # Dropping the extractor's categories at the real SSE boundary loses diagnostics.
    monkeypatch.setenv("SKILLCUE_BUILD_CHANNEL", "alpha")
    monkeypatch.setattr(
        chat_router, "_resolve_chat", lambda *args, **kwargs: ("openrouter", "safe/model", "configured")
    )
    budgets = []
    images = []

    async def complete(messages, provider, model, **kwargs):
        assert (provider, model) == ("openrouter", "safe/model")
        assert kwargs["screen_workload_phase"] == "observation"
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

    monkeypatch.setattr(provider_adapter, "complete", complete)
    response = client.post(
        "/chat/screen/stream",
        json={
            "image": "data:image/jpeg;base64,QUJD",
            "question": "Read the visible task",
            "structuredScreen": True,
            "taskAction": "new",
        },
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    events = _events(response)
    assert len(events) == 1
    error = events[0]
    assert error["type"] == "error"
    assert error["code"] == "invalid_screen_observation"
    assert error["status"] == 422
    assert error["model"] == "safe/model"
    assert error["model_source"] == "configured"
    assert error["message"] == "Не удалось надёжно прочитать экран. Повторите снимок."
    assert error["validation_issues"] == ["observation_truncated", "observation_invalid_json"]
    assert not any(event["type"] in {"chunk", "done"} for event in events)
    assert "PRIVATE" not in response.text
    assert budgets == [1800, 4096]
    assert images == [["data:image/jpeg;base64,QUJD"], ["data:image/jpeg;base64,QUJD"]]


@pytest.mark.usefixtures("signed_account")
def test_code_request_repairs_prose_before_successful_completion(client, monkeypatch):
    async def prose_stream(*args, **kwargs):
        yield "Я напишу функцию, которая возвращает квадрат числа."

    async def code_completion(*args, **kwargs):
        return CODE

    monkeypatch.setattr(provider_adapter, "stream_chat", prose_stream)
    monkeypatch.setattr(provider_adapter, "complete", code_completion)
    response = client.post(
        "/chat/interview/stream",
        json={
            "question": "Можешь написать функцию square, возвращающую квадрат числа?",
            "fast_answer": True,
        },
    )
    events = _events(response)
    done = next(event for event in events if event["type"] == "done")
    assert done["spoken"] == CODE
    assert done["correction"]["question_intent"] == "technical_task"


@pytest.mark.usefixtures("signed_account")
def test_failed_code_repair_is_not_published_as_success(client, monkeypatch):
    async def prose_stream(*args, **kwargs):
        yield "Я напишу функцию."

    async def incomplete_completion(*args, **kwargs):
        return "Будет функция, которая возвращает квадрат."

    monkeypatch.setattr(provider_adapter, "stream_chat", prose_stream)
    monkeypatch.setattr(provider_adapter, "complete", incomplete_completion)
    events = _events(
        client.post(
            "/chat/interview/stream",
            json={"question": "Напиши код функции square.", "fast_answer": True},
        )
    )
    assert not any(event["type"] == "done" for event in events)
    assert any(
        event["type"] == "stream_failed" and event["reason"] == "incomplete_response"
        for event in events
    )


_ROUND3_MISSING_PYTEST = '''Сначала создам модуль калькулятора с функцией сложения, затем напишу тесты на pytest с параметризацией для проверки положительных чисел, отрицательных и нуля, используя русские комментарии.

```python
# Импортируем функцию из модуля calculator
from calculator import add

# Определяем тестовую функцию с параметризацией входных данных
@pytest.mark.parametrize("a, b, expected", [
    (1, 2, 3),          # Положительные числа: 1 + 2 = 3
    (-1, -2, -3),       # Отрицательные числа: -1 + -2 = -3
    (0, 5, 5),          # Ноль и положительное число: 0 + 5 = 5
])
def test_add(a, b, expected):
    # Вызываем функцию сложения с аргументами a и b
    result = add(a, b)
    # Проверяем, что результат равен ожидаемому значению
    assert result == expected
```'''


_ROUND4_SUBSTITUTE = '''Сначала создам модуль с функцией сложения, затем напишу тесты через pytest с параметризацией для проверки целых чисел, включая отрицательные и ноль.

```python
# Импортируем pytest для запуска тестов
import pytest

# Определяем тестируемую функцию сложения
def add(a, b):
    # Возвращаем сумму двух переданных аргументов
    return a + b

# Тестовая функция с параметризацией входных данных
@pytest.mark.parametrize("a, b, expected", [
    (1, 2, 3),          # Положительные числа: 1 плюс 2 равно 3
    (-1, -2, -3),       # Отрицательные числа: минус 1 плюс минус 2 равно минус 3
    (0, 5, 5),          # Ноль и положительное число: 0 плюс 5 равно 5
    (0, 0, 0)           # Два нуля: 0 плюс 0 равно 0
])
def test_add_numbers(a, b, expected):
    # Вызываем функцию сложения с параметрами a и b
    result = add(a, b)
    # Проверяем, что результат совпадает с ожидаемым значением
    assert result == expected
```'''


@pytest.mark.usefixtures("signed_account")
@pytest.mark.parametrize("valid_repair", [True, False])
def test_round4_exact_substitute_uses_one_repair_and_never_publishes_invalid_done(
    client, monkeypatch, valid_repair,
):
    repaired = _ROUND4_SUBSTITUTE.replace(
        "def add(a, b):\n    # Возвращаем сумму двух переданных аргументов\n    return a + b",
        "from calculator import add",
    ) if valid_repair else _ROUND4_SUBSTITUTE
    calls = []

    async def stream(messages, *args, **kwargs):
        calls.append(("initial", messages))
        yield _ROUND4_SUBSTITUTE

    async def completion(messages, *args, **kwargs):
        calls.append(("repair", messages))
        return repaired

    monkeypatch.setattr(provider_adapter, "stream_chat", stream)
    monkeypatch.setattr(provider_adapter, "complete", completion)
    events = _events(client.post(
        "/chat/interview/stream",
        json={"question": "Напиши тесты на pytest для функции add(a, b) из модуля calculator. Функция возвращает сумму двух чисел. Используй parametrize и проверь положительные, отрицательные числа и ноль. Код с русскими комментариями.", "fast_answer": True},
    ))
    assert [phase for phase, _ in calls] == ["initial", "repair"]
    assert _ROUND4_SUBSTITUTE in calls[1][1][-1]["content"]
    if valid_repair:
        done = next(event for event in events if event["type"] == "done")
        assert done["spoken"] == repaired
        assert done["correction"]["codeDeliveryRepaired"] is True
    else:
        assert not any(event["type"] == "done" for event in events)
        assert any(event["type"] == "stream_failed" and event["reason"] == "incomplete_response" for event in events)


@pytest.mark.usefixtures("signed_account")
def test_round3_missing_pytest_import_draft_gets_one_live_delivery_repair(client, monkeypatch):
    repaired = _ROUND3_MISSING_PYTEST.replace("from calculator import add", "import pytest\nfrom calculator import add")
    calls = []

    async def broken_stream(messages, *args, **kwargs):
        calls.append(("initial", messages))
        yield _ROUND3_MISSING_PYTEST

    async def completion(messages, *args, **kwargs):
        calls.append(("repair", messages))
        return repaired

    monkeypatch.setattr(provider_adapter, "stream_chat", broken_stream)
    monkeypatch.setattr(provider_adapter, "complete", completion)
    events = _events(client.post(
        "/chat/interview/stream",
        json={"question": "Напиши тесты на pytest для функции add(a, b).", "fast_answer": True},
    ))
    done = next(event for event in events if event["type"] == "done")
    assert done["spoken"] == repaired
    assert done["correction"]["codeDeliveryRepaired"] is True
    assert [phase for phase, _ in calls] == ["initial", "repair"]
    assert "imports" in calls[0][1][-1]["content"]
    assert "imports" in calls[1][1][-1]["content"]
    assert _ROUND3_MISSING_PYTEST in calls[1][1][-1]["content"]


@pytest.mark.usefixtures("signed_account")
def test_round3_missing_framework_repair_failure_never_publishes_done(client, monkeypatch):
    calls = []

    async def broken_stream(*args, **kwargs):
        calls.append("initial")
        yield _ROUND3_MISSING_PYTEST

    async def broken_completion(*args, **kwargs):
        calls.append("repair")
        return _ROUND3_MISSING_PYTEST

    monkeypatch.setattr(provider_adapter, "stream_chat", broken_stream)
    monkeypatch.setattr(provider_adapter, "complete", broken_completion)
    events = _events(client.post(
        "/chat/interview/stream",
        json={"question": "Напиши тесты на pytest для функции add(a, b).", "fast_answer": True},
    ))
    assert calls == ["initial", "repair"]
    assert not any(event["type"] == "done" for event in events)
    assert any(event["type"] == "stream_failed" and event["reason"] == "incomplete_response" for event in events)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content,finish", [(None, "stop"), ("", "stop"), ("   ", "stop"), ("partial code", "length")]
)
async def test_provider_completion_rejects_empty_or_truncated_results(monkeypatch, content, finish):
    async def resolve(_provider):
        return "openrouter", "https://openrouter.ai/api/v1", "test-only"

    async def response(request):
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"finish_reason": finish, "message": {"role": "assistant", "content": content}}
                ],
                "usage": {"completion_tokens": 1800},
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
        monkeypatch.setattr(provider_adapter, "_resolve", resolve)
        monkeypatch.setattr(provider_adapter, "get_client", lambda: client)
        with pytest.raises(AppError) as error:
            await provider_adapter.complete(
                [{"role": "user", "content": "test"}], model="safe/model"
            )
    assert error.value.code == "incomplete_response"


@pytest.mark.asyncio
@pytest.mark.parametrize("code_required,expected_budget", [(True, 3200), (False, 750)])
async def test_live_code_budget_and_long_stream_are_preserved(
    monkeypatch, code_required, expected_budget
):
    expected = "```python\n" + "result = 42  # Сохранить результат\n" * 180 + "print(result)\n```"

    async def resolve(_provider):
        return "openrouter", "https://openrouter.ai/api/v1", "test-only"

    async def response(request):
        payload = json.loads(request.content)
        assert payload["max_tokens"] == expected_budget
        chunk = {"choices": [{"delta": {"content": expected}, "finish_reason": "stop"}]}
        return httpx.Response(200, text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n")

    async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
        monkeypatch.setattr(provider_adapter, "_resolve", resolve)
        monkeypatch.setattr(provider_adapter, "get_client", lambda: client)
        actual = "".join(
            [
                chunk
                async for chunk in provider_adapter.stream_chat(
                    [{"role": "user", "content": "fixture"}],
                    provider="openrouter",
                    model="qwen/qwen3.5-flash-02-23",
                    live_fast=True,
                    max_tokens=3200,
                    require_complete=code_required,
                )
            ]
        )
    assert actual == expected


def _observation():
    # Literal required schema; no behavior from the extractor computes expectations.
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
        "visible_text": "Что такое идемпотентность?",
        "findings": [
            {
                "claim": "Требуется определение",
                "evidence": "Что такое идемпотентность?",
                "kind": "requirement",
                "supersedes": None,
            }
        ],
        "sources": [
            {"text": "Что такое идемпотентность?", "kind": "task_text", "supersedes": None}
        ],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "opening,closing", [("```json\n", "\n```"), ("```json\r\n", "\r\n```"), ("```\n", "\n```")]
)
async def test_complete_json_fence_is_read_without_repeating_capture(opening, closing):
    responses = iter([opening + json.dumps(_observation()) + closing])

    async def complete(*args, **kwargs):
        return next(responses)

    result = await _extract_observation(
        image="data:image/png;base64,test",
        state=None,
        latest_correction="",
        context="",
        provider="openrouter",
        model="safe/model",
        reasoning=None,
        complete=complete,
    )
    assert isinstance(result, _ScreenObservation)
    assert result.visible_text == "Что такое идемпотентность?"


@pytest.mark.asyncio
async def test_incomplete_observation_is_retried_with_same_evidence():
    attempts = 0

    async def complete(messages, *args, **kwargs):
        nonlocal attempts
        attempts += 1
        assert messages[1]["content"][1]["image_url"]["url"] == "data:image/png;base64/test"
        if attempts == 1:
            raise AppError("No final content", 502, "incomplete_response")
        return json.dumps(_observation())

    result = await _extract_observation(
        image="data:image/png;base64/test",
        state=None,
        latest_correction="",
        context="",
        provider="openrouter",
        model="safe/model",
        reasoning=None,
        complete=complete,
    )
    assert result.visible_text == "Что такое идемпотентность?"
    assert attempts == 2


@pytest.mark.asyncio
async def test_theory_answer_does_not_trigger_code_repair(monkeypatch):
    async def stream(*args, **kwargs):
        yield "Декоратор оборачивает функцию и добавляет поведение."

    async def forbidden(*args, **kwargs):
        raise AssertionError("theory must not make an extra completion call")

    monkeypatch.setattr(provider_adapter, "stream_chat", stream)
    monkeypatch.setattr(provider_adapter, "complete", forbidden)
    events = [
        json.loads(event[6:])
        async for event in chat_router._interview_event_stream(
            provider="openrouter",
            model="safe/model",
            source="test",
            payload=chat_router.InterviewPayload(question="Что такое декоратор?", fast_answer=True),
            resume="",
            vacancy="",
        )
    ]
    assert events[-1]["type"] == "done"
    assert events[-1]["spoken"] == "Декоратор оборачивает функцию и добавляет поведение."


@pytest.mark.asyncio
async def test_reasoning_only_code_answer_recovers_from_validated_evidence():
    observation = _observation()
    text = 'Вывести имена людей, заканчивающиеся на "man". Поля результата: name. Схема: Passenger(id, name).'
    observation.update(
        task_kind="code",
        response_kind="code_solution",
        objective=text,
        code_language="sql",
        expected_sql_statement_kind="select",
        visible_text=text,
        required_sql_identifiers=["name"],
        required_literals=["man"],
    )
    observation["findings"] = [
        {
            "claim": "Имена должны оканчиваться на man",
            "evidence": text,
            "kind": "requirement",
            "supersedes": None,
        }
    ]
    observation["sources"] = [{"text": text, "kind": "task_text", "supersedes": None}]
    answer = "Выбрать имена с окончанием man.\n\n```sql\nSELECT name -- Выбрать имя\nFROM Passenger -- Читать пассажиров\nWHERE name LIKE '%man'; -- Отфильтровать окончание\n```"
    phases = []

    async def complete(messages, *args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        if len(phases) == 1:
            return json.dumps(observation)
        if len(phases) == 2:
            raise AppError("Reasoning exhausted output budget", 502, "incomplete_response")
        # The retry must use precisely the already validated textual ledger,
        # not unrelated history or a fresh capture containing another task.
        assert text in messages[1]["content"]
        assert "image_url" not in json.dumps(messages)
        assert kwargs["reasoning"] == {"enabled": False, "exclude": True}
        return answer

    result = await run_screen_task_pipeline(
        previous_images=(),
        current_image="data:image/png;base64,test",
        latest_correction="",
        context="",
        prior_solution_summary=None,
        task_state=None,
        task_action="new",
        provider="openrouter",
        model="safe/model",
        max_tokens=4200,
        reasoning={"effort": "medium", "exclude": True},
        now_ms=1000,
        complete=complete,
    )
    assert "WHERE name LIKE '%man'" in result.answer
    assert phases == ["observation", "answer", "answer"]


@pytest.mark.asyncio
async def test_reasoning_only_code_recovery_is_bounded():
    # A network/provider failure is not an instruction to retry forever.
    attempts = 0

    async def complete(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        raise AppError("Reasoning-only output", 502, "incomplete_response")

    with pytest.raises(Exception) as error:
        await run_screen_task_pipeline(
            previous_images=(),
            current_image="data:image/png;base64,test",
            latest_correction="",
            context="",
            prior_solution_summary=None,
            task_state=None,
            task_action="new",
            provider="openrouter",
            model="safe/model",
            max_tokens=4200,
            reasoning=None,
            now_ms=1000,
            complete=complete,
        )
    assert getattr(error.value, "code", None) == "invalid_screen_observation"
    assert attempts == 2


@pytest.mark.asyncio
async def test_failed_billed_screen_calls_remain_in_usage(db_session, monkeypatch):
    async def completion(*args, **kwargs):
        provider_adapter._last_usage.set({"prompt_tokens": 12, "completion_tokens": 5})
        raise AppError("Reasoning-only reply", 502, "incomplete_response")

    monkeypatch.setattr(provider_adapter, "complete", completion)
    payload = chat_router.ScreenAssistPayload(
        image="data:image/png;base64,test", question="Read", structuredScreen=True, taskAction="new"
    )
    events = [
        event
        async for event in chat_router._structured_screen_event_stream(
            payload=payload,
            image=payload.image,
            previous_images=[],
            provider="openrouter",
            model="safe/model",
            model_source="test",
            max_tokens=4200,
            reasoning=None,
            db=db_session,
        )
    ]
    assert any("invalid_screen_observation" in event for event in events)
    rows = db_session.query(ApiUsage).all()
    assert len(rows) == 1
    assert (rows[0].tokens_in, rows[0].tokens_out) == (24, 10)


@pytest.mark.asyncio
async def test_voice_code_repair_accounts_for_both_provider_calls(db_session, monkeypatch):
    session = InterviewSession(mode="interview")
    db_session.add(session)
    db_session.commit()

    async def stream(*args, **kwargs):
        provider_adapter._last_usage.set({"prompt_tokens": 12, "completion_tokens": 5})
        yield "Я напишу функцию."

    async def completion(*args, **kwargs):
        provider_adapter._last_usage.set({"prompt_tokens": 20, "completion_tokens": 7})
        return CODE

    monkeypatch.setattr(provider_adapter, "stream_chat", stream)
    monkeypatch.setattr(provider_adapter, "complete", completion)
    payload = chat_router.InterviewPayload(
        question="Напиши код функции square.", fast_answer=True, session_id=session.id
    )
    events = [
        json.loads(event[6:])
        async for event in chat_router._interview_event_stream(
            provider="openrouter",
            model="safe/model",
            source="test",
            payload=payload,
            resume="",
            vacancy="",
            db=db_session,
        )
    ]
    assert events[-1]["type"] == "done"
    assert events[-1]["spoken"] == CODE
    rows = db_session.query(ApiUsage).all()
    assert len(rows) == 1
    assert (rows[0].tokens_in, rows[0].tokens_out) == (32, 12)


@pytest.mark.parametrize(
    "directive",
    [
        "Назовите результат income_from_female.",
        "Назвать столбец «income_from_female».",
        "Name the result income_from_female.",
        "Name the column 'income_from_female'.",
    ],
)
def test_explicit_result_names_are_identifiers_not_filter_literals(directive):
    observation = _observation()
    text = f"Посчитать доход для статуса 'Paid'. {directive}"
    observation.update(
        task_kind="code",
        response_kind="code_solution",
        code_language="sql",
        expected_sql_statement_kind="select",
        objective=text,
        visible_text=text,
        required_literals=["Paid", "income_from_female"],
    )
    observation["sources"] = [{"text": text, "kind": "task_text", "supersedes": None}]
    grounded = _ground_sql_observation(
        _ScreenObservation.model_validate_json(json.dumps(observation))
    )
    assert grounded.required_literals == ["Paid"]
    assert grounded.required_sql_identifiers == ["income_from_female"]


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", [None, "alias", "filter"])
async def test_realistic_sql_result_name_misclassification_does_not_retry_correct_answer(fault):
    observation = _observation()
    text = (
        "Напишите запрос, который считает суммарный доход: price * items только для "
        "user_gender = female. Сравнение пола должно быть без учёта регистра. "
        "Назовите результат income_from_female."
    )
    observation.update(
        task_kind="code",
        response_kind="code_solution",
        code_language="sql",
        expected_sql_statement_kind="select",
        objective=text,
        visible_text=text,
        required_sql_identifiers=["Purchases", "price", "items", "user_gender"],
        required_literals=["female", "income_from_female"],
    )
    observation["sources"] = [
        {"text": text, "kind": "task_text", "supersedes": None},
        {
            "text": "Purchases(price DECIMAL, items INT, user_gender TEXT)",
            "kind": "schema",
            "supersedes": None,
        },
    ]
    answer = (
        "Вычислить суммарный доход от покупок женщин.\n\n```sql\n"
        "SELECT SUM(price * items) AS income_from_female\nFROM Purchases\n"
        "WHERE LOWER(user_gender) = 'female';\n```"
    )
    if fault == "alias":
        answer = answer.replace("AS income_from_female", "AS total")
    elif fault == "filter":
        answer = answer.replace("'female'", "'male'")
    phases = []

    async def complete(*args, **kwargs):
        phases.append(kwargs["screen_workload_phase"])
        return json.dumps(observation) if len(phases) == 1 else answer

    request = {
        "previous_images": (),
        "current_image": "data:image/png;base64,test",
        "latest_correction": "",
        "context": "",
        "prior_solution_summary": None,
        "task_state": None,
        "task_action": "new",
        "provider": "openrouter",
        "model": "safe/model",
        "max_tokens": 4200,
        "reasoning": None,
        "now_ms": 1000,
        "complete": complete,
    }
    if fault is not None:
        with pytest.raises(ScreenTaskPipelineError) as error:
            await run_screen_task_pipeline(**request)
        assert getattr(error.value, "code", None) == "invalid_screen_answer"
        assert len(phases) == 4
        return
    result = await run_screen_task_pipeline(**request)
    assert result.answer == answer
    assert phases == ["observation", "answer"]
