"""Real HTTP negotiation; only provider answer transport is doubled."""
import json

import pytest
from conftest import TestingSessionLocal

from app.db.models import Answer, InterviewSession
from app.routers import chat
from app.services import provider_adapter

CODE = "```python\ndef square(value):\n    return value * value\n```"
@pytest.fixture(autouse=True)
def isolated_provider(monkeypatch, db_session):
    monkeypatch.setattr(chat, "SessionLocal", TestingSessionLocal)
    session = InterviewSession(mode="interview")
    db_session.add(session)
    db_session.commit()
    async def stream(*args, **kwargs):
        yield CODE
    monkeypatch.setattr(provider_adapter, "stream_chat", stream)
    return session.id
@pytest.mark.usefixtures("signed_account")
@pytest.mark.parametrize("question,required", [
    ("Мне\u0085нужен код.", "code"),
    ("Write a funct\u0131on square.", "code"),
    ("Мне нужен код\uFEFFподтверждения.", "code"),
    ("Мне нужен код.", "code"),
    ("Что такое декоратор?", "text"),
])
def test_contract_precedes_answer(client, question, required, isolated_provider, db_session):
    response = client.post("/chat/interview/stream", json={"question": question, "fast_answer": True, "delivery_contract_version": 1, "session_id": isolated_provider})
    assert response.status_code == 200
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[0] == {"type": "delivery_contract", "version": 1, "required": required, "allow_partial": required == "text"}
    assert sum(event["type"] == "delivery_contract" for event in events) == 1
    assert events[-1]["type"] == "done"
    assert db_session.query(Answer).one().answer_spoken == CODE
@pytest.mark.usefixtures("signed_account")
@pytest.mark.parametrize("version", [None, 2])
def test_unnegotiated_protocol_unchanged(client, version):
    payload = {"question": "Мне нужен код.", "fast_answer": True}
    if version is not None:
        payload["delivery_contract_version"] = version
    response = client.post("/chat/interview/stream", json=payload)
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[0]["type"] == "chunk"
    assert events[-1]["type"] == "done"
    assert not any(event["type"] == "delivery_contract" for event in events)
@pytest.mark.usefixtures("signed_account")
def test_provider_failure_never_persists_draft(client, monkeypatch, db_session, isolated_provider):
    async def broken_stream(*args, **kwargs):
        yield "```python\ndef square(value):\n    return ("
        raise RuntimeError("isolated provider failed")
    monkeypatch.setattr(provider_adapter, "stream_chat", broken_stream)
    response = client.post("/chat/interview/stream", json={"question": "Мне\u0085нужен код.", "fast_answer": True, "delivery_contract_version": 1, "session_id": isolated_provider})
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[0] == {"type": "delivery_contract", "version": 1, "required": "code", "allow_partial": False}
    assert events[-1]["type"] == "stream_failed"
    assert not any(event["type"] == "done" for event in events)
    assert db_session.query(Answer).count() == 0


@pytest.mark.usefixtures("signed_account")
@pytest.mark.parametrize("raw,resolved,required", [
    ("Что такое декоратор?", "Write a funct\u0131on square.", "code"),
    ("Мне нужен код.", "Что такое декоратор?", "text"),
])
def test_contract_uses_final_resolved_question(client, raw, resolved, required):
    response = client.post("/chat/interview/stream", json={
        "question": raw, "raw_question": raw, "resolved_follow_up_question": resolved,
        "fast_answer": False, "delivery_contract_version": 1,
    })
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[0] == {"type": "delivery_contract", "version": 1, "required": required, "allow_partial": required == "text"}
    assert events[-1]["type"] == "done"


@pytest.mark.usefixtures("signed_account")
def test_repair_done_persists_only_complete_replacement(client, monkeypatch, db_session, isolated_provider):
    async def draft_stream(*args, **kwargs):
        yield "```python\ndef square(value):\n    return ("
    async def repair(*args, **kwargs):
        return CODE
    monkeypatch.setattr(provider_adapter, "stream_chat", draft_stream)
    monkeypatch.setattr(provider_adapter, "complete", repair)
    response = client.post("/chat/interview/stream", json={
        "question": "Мне\u0085нужен код.", "fast_answer": True,
        "delivery_contract_version": 1, "session_id": isolated_provider,
    })
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[0] == {"type": "delivery_contract", "version": 1, "required": "code", "allow_partial": False}
    assert events[-1]["type"] == "done"
    assert events[-1]["spoken"] == CODE
    assert db_session.query(Answer).one().answer_spoken == CODE
