"""Direct request ownership and real HTTP delivery; only providers are doubled."""

import json

import pytest
from conftest import TestingSessionLocal

from app.db.models import Answer, InterviewSession
from app.routers import chat
from app.services import provider_adapter
from app.services.live_code_contract import requires_code_delivery

REPORT_REQUEST = "Раз, раз, раз, раз. Вот сейчас мне нормальный код."
CODE = "```python\ndef square(value):  # Вычислить квадрат\n    return value * value  # Вернуть результат\n```"
THEORY = "Декоратор оборачивает функцию и добавляет поведение."


@pytest.fixture(autouse=True)
def isolated_stream_database(monkeypatch, db_session):
    # The HTTP stream opens its own session beyond the get_db override.
    monkeypatch.setattr(chat, "SessionLocal", TestingSessionLocal)
    session = InterviewSession(mode="interview")
    db_session.add(session)
    db_session.commit()
    return session.id


def test_exact_report_request_requires_code():
    assert requires_code_delivery(REPORT_REQUEST) is True


@pytest.mark.parametrize("question", [
    "Вот сейчас мне нормальный код.",
    "Мне нужен готовый код декоратора.",
    "Нужен код для теста на Pytest.",
    "Мне нужен код класса с Pydantic.",
    "  МНЕ   НУЖЕН полный рабочий КОД функции.  ",
    "Мне нужен актуальный код.",
    "Что такое декоратор? Мне нужен код декоратора.",
    "Напиши код декоратора и пример вызова.",
    "Что такое Python?\nУточнение кандидата:\nМне нужен код.",
    "Мне нужен код " + "а" * 226,
    "Он сказал: «Раз. Мне нужен код декоратора». Мне нужен рабочий код.",
    'Он сказал: "Раз. Мне нужен код". Нужен код функции.',
    'Он сказал: «Напиши код».',  # Legacy verbs still take priority.
    'Мне нужен код«декоратора».',
])
def test_owned_code_requests(question):
    assert requires_code_delivery(question) is True


@pytest.mark.parametrize("question", [
    "Что такое декоратор в Python?",
    "Объясни, зачем мне нужен код декоратора.",
    "Он сказал: «Мне нужен код декоратора».",
    "Он сказал: «Раз. Мне нужен код декоратора».",
    "Он сказал: «Раз.\nМне нужен код декоратора».",
    'Он сказал: "Раз. Мне нужен код декоратора".',
    "Он сказал: 'Раз.\nМне нужен код декоратора'.",
    "Он сказал: “Раз. Мне нужен код декоратора”.",
    "Он сказал: „Раз.\nМне нужен код декоратора“.",
    "Он сказал: ‘Раз. Мне нужен код декоратора’.",
    "Мне нужен код «" + "а" * 226 + "»",
    "Мне нужен код подтверждения.",
    "Мне нужен код активации.",
    "Мне нужен код доступа.",
    "Мне нужен код из письма.",
    "Мне нужен код ошибки.",
    "Мне нужен код, но не пиши его.",
    "Мне нужен код, но не пишите его.",
    "Мне нужен код; писать его не надо.",
    "Нужен ответ без кода.",
    "Мне нужен код без кода.",
    "Мне нужен код, но он не нужен.",
    "Нужен кодекс команды.",
    "Мне нужен нормальный готовый полный код.",
    "Мне нужен код " + "а" * 227,
    "Напиши код.\nУточнение кандидата:\nЧто такое декоратор?",
    "Мне нужен код.\nУточнение кандидата:\nЧто такое декоратор?",
])
def test_non_code_requests(question):
    assert requires_code_delivery(question) is False


def events(response):
    assert response.status_code == 200
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def provider_replies(monkeypatch, initial, repaired):
    repairs = []

    async def stream(*args, **kwargs):
        yield initial

    async def complete(*args, **kwargs):
        repairs.append(kwargs)
        return repaired

    monkeypatch.setattr(provider_adapter, "stream_chat", stream)
    monkeypatch.setattr(provider_adapter, "complete", complete)
    return repairs


def request(client, question):
    # All HTTP acceptance cases exercise successful answer persistence too.
    with TestingSessionLocal() as db:
        session_id = db.query(InterviewSession).one().id
    return events(client.post("/chat/interview/stream", json={
        "question": question, "fast_answer": True, "session_id": session_id,
    }))


@pytest.mark.usefixtures("signed_account")
@pytest.mark.parametrize("question", [REPORT_REQUEST, "Вот сейчас мне нормальный код."])
def test_report_request_delivers_repaired_code(client, monkeypatch, db_session, question):
    repairs = provider_replies(monkeypatch, "Сейчас напишу нормальный код.", CODE)
    done = next(event for event in request(client, question) if event.get("type") == "done")
    assert done["spoken"] == CODE
    assert done["correction"]["codeDeliveryRepaired"] is True
    assert len(repairs) == 1
    answer = db_session.query(Answer).filter(Answer.id == done["id"]).one()
    assert answer.answer_spoken == CODE


@pytest.mark.usefixtures("signed_account")
def test_initial_valid_code_needs_no_repair(client, monkeypatch, db_session):
    repairs = provider_replies(monkeypatch, CODE, "Unexpected repair")
    done = next(event for event in request(client, REPORT_REQUEST) if event["type"] == "done")
    assert done["spoken"] == CODE
    assert not done["correction"].get("codeDeliveryRepaired", False)
    assert repairs == []
    assert db_session.query(Answer).one().answer_spoken == CODE


@pytest.mark.usefixtures("signed_account")
def test_invalid_repair_cannot_publish_or_persist_success(client, monkeypatch, db_session):
    repairs = provider_replies(monkeypatch, "Сейчас напишу нормальный код.", "Будет готовый код.")
    actual = request(client, REPORT_REQUEST)
    assert not any(event["type"] == "done" for event in actual)
    assert any(event["type"] == "stream_failed" and event["reason"] == "incomplete_response" for event in actual)
    assert len(repairs) == 1
    assert db_session.query(Answer).count() == 0


@pytest.mark.usefixtures("signed_account")
def test_consecutive_report_requests_each_deliver_code(client, monkeypatch, db_session):
    repairs = provider_replies(monkeypatch, "Сейчас напишу нормальный код.", CODE)
    ids = []
    for _ in range(2):
        done = next(event for event in request(client, REPORT_REQUEST) if event["type"] == "done")
        assert done["spoken"] == CODE
        assert done["correction"]["codeDeliveryRepaired"] is True
        ids.append(done["id"])
    assert ids[0] != ids[1]
    assert len(repairs) == 2
    assert [answer.answer_spoken for answer in db_session.query(Answer).all()] == [CODE, CODE]


@pytest.mark.usefixtures("signed_account")
def test_latest_theory_clarification_needs_no_repair(client, monkeypatch, db_session):
    repairs = provider_replies(monkeypatch, THEORY, CODE)
    question = REPORT_REQUEST + "\nУточнение кандидата:\nЧто такое декоратор?"
    done = next(event for event in request(client, question) if event["type"] == "done")
    assert done["spoken"] == THEORY
    assert repairs == []
    assert db_session.query(Answer).one().answer_spoken == THEORY


@pytest.mark.usefixtures("signed_account")
def test_multisentence_quote_allows_prose_without_repair(client, monkeypatch, db_session):
    repairs = provider_replies(monkeypatch, THEORY, CODE)
    actual = request(client, "Он сказал: «Раз. Мне нужен код декоратора».")
    done = next(event for event in actual if event["type"] == "done")
    assert done["spoken"] == THEORY
    assert repairs == []
    assert db_session.query(Answer).one().answer_spoken == THEORY


@pytest.mark.usefixtures("signed_account")
@pytest.mark.parametrize("repaired,successful", [
    ("```python\nfrom calculator import add\ndef test_add():\n    assert add(2, 3) == 5\n```", True),
    ("```python\ndef add(a, b):\n    return a + b\ndef test_add():\n    assert add(2, 3) == 5\n```", False),
])
def test_named_existing_pytest_subject_requires_import(client, monkeypatch, db_session, repaired, successful):
    substitute = "```python\ndef add(a, b):\n    return a + b\ndef test_add():\n    assert add(2, 3) == 5\n```"
    repairs = provider_replies(monkeypatch, substitute, repaired)
    actual = request(client, "Мне нужен код для теста на Pytest для функции add из модуля calculator.")
    if successful:
        done = next(event for event in actual if event["type"] == "done")
        assert done["spoken"] == repaired
        assert done["correction"]["codeDeliveryRepaired"] is True
        assert db_session.query(Answer).one().answer_spoken == repaired
    else:
        assert not any(event["type"] == "done" for event in actual)
        assert any(event["type"] == "stream_failed" and event["reason"] == "incomplete_response" for event in actual)
        assert db_session.query(Answer).count() == 0
    assert len(repairs) == 1
