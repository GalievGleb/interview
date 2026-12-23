"""Real signed entitlements and isolated SQLite: no gateway or user data."""

import asyncio
import base64
import json
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.db.models import ApiUsage, AppMeta, Document, InterviewSession, Transcript
from app.routers import chat
from app.routers.license import (
    ActivatePayload,
    activate_managed_license,
    deactivate_managed_license,
)
from app.services import candidate_profile, license, provider_adapter, quota
from app.services.session_analysis import analyze_session


@pytest.fixture
def account_keys(monkeypatch):
    monkeypatch.setenv("SKILLCUE_BUILD_CHANNEL", "alpha")
    signer = Ed25519PrivateKey.generate()
    monkeypatch.setattr(
        license,
        "PUBLIC_KEY_HEX",
        signer.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex(),
    )

    def mint(account, *, expired=False, manual=False):
        payload = {
            "email": f"{account}@example.test",
            "plan": "max",
            "tokens_month": 2000,
            "expires_at": time.time() + (-60 if expired else 3600),
        }
        if not manual:
            payload.update(account_id=account, source="account")
        raw = json.dumps(payload).encode()

        def encode(value):
            return base64.urlsafe_b64encode(value).decode().rstrip("=")

        return f"SKILLCUE-{encode(raw)}.{encode(signer.sign(raw))}"

    return mint


def activate(db, mint, account):
    return activate_managed_license(ActivatePayload(key=mint(account)), db)


def test_a_b_a_preserves_each_accounts_consumption(db_session, account_keys):
    db = db_session
    activate(db, account_keys, "A")
    owner = quota.capture_usage_account_id(db)
    db.add(chat._chat_usage("offline", "x" * 8000, user_id=owner))
    db.commit()
    assert quota.current_entitlements(db)["tokens_left_month"] == 0
    deactivate_managed_license(db)
    assert activate(db, account_keys, "B")["tokens_left_month"] == 2000
    db.add(ApiUsage(provider="offline", kind="chat", user_id="B", tokens_in=100))
    db.commit()
    deactivate_managed_license(db)
    assert activate(db, account_keys, "A")["tokens_left_month"] == 0
    assert activate(db, account_keys, "B")["tokens_left_month"] == 1900
    assert db.query(ApiUsage).count() == 2


@pytest.mark.parametrize("transition", ["replace", "logout", "status"])
def test_legacy_rows_adopt_existing_verified_owner_once(db_session, account_keys, transition):
    db = db_session
    db.add(AppMeta(key="managed_license_key", value=account_keys("A")))
    db.add(ApiUsage(provider="old", kind="chat", tokens_in=2000))
    db.commit()
    if transition == "replace":
        assert activate(db, account_keys, "B")["tokens_left_month"] == 2000
    elif transition == "logout":
        deactivate_managed_license(db)
    else:
        assert quota.current_entitlements(db)["tokens_left_month"] == 0
    assert db.query(ApiUsage).one().user_id == "A"
    assert activate(db, account_keys, "A")["tokens_left_month"] == 0
    # Later manual/unassignable rows must never be re-adopted on a repeat.
    db.add(ApiUsage(provider="manual", kind="chat", tokens_in=500))
    db.commit()
    assert activate(db, account_keys, "B")["tokens_left_month"] == 2000
    assert activate(db, account_keys, "A")["tokens_left_month"] == 0
    assert db.query(ApiUsage).filter(ApiUsage.user_id.is_(None)).count() == 1


@pytest.mark.parametrize("old_key", ["absent", "expired", "invalid"])
def test_unassignable_legacy_rows_stay_stored_without_charging_future_accounts(
    db_session, account_keys, old_key
):
    db = db_session
    if old_key != "absent":
        key = account_keys("A", expired=True) if old_key == "expired" else "SKILLCUE-forged"
        db.add(AppMeta(key="managed_license_key", value=key))
    db.add(ApiUsage(provider="old", kind="chat", tokens_in=2000))
    db.commit()
    assert activate(db, account_keys, "B")["tokens_left_month"] == 2000
    assert activate(db, account_keys, "A")["tokens_left_month"] == 2000
    assert db.query(ApiUsage).one().user_id is None


def test_migration_and_license_replacement_rollback_together(db_session, account_keys, monkeypatch):
    db = db_session
    db.add(AppMeta(key="managed_license_key", value=account_keys("A")))
    db.add(ApiUsage(provider="old", kind="chat", tokens_in=2000))
    db.commit()
    with monkeypatch.context() as patch:
        patch.setattr(db, "commit", lambda: (_ for _ in ()).throw(RuntimeError("disk error")))
        with pytest.raises(RuntimeError, match="disk error"):
            activate(db, account_keys, "B")
    db.rollback()
    assert db.query(ApiUsage).one().user_id is None
    assert activate(db, account_keys, "B")["tokens_left_month"] == 2000
    assert db.query(ApiUsage).one().user_id == "A"


@pytest.mark.parametrize("channel", ["stable", "dev"])
def test_manual_and_dev_keep_device_usage_semantics(db_session, account_keys, monkeypatch, channel):
    monkeypatch.setenv("SKILLCUE_BUILD_CHANNEL", channel)
    monkeypatch.delenv("SKILLCUE_ACCOUNT_REQUIRED", raising=False)
    db_session.add(AppMeta(key="license_key", value=account_keys("manual", manual=True)))
    db_session.add(ApiUsage(provider="old", kind="chat", tokens_in=2000))
    db_session.commit()
    assert quota.capture_usage_account_id(db_session) is None
    assert quota.current_entitlements(db_session)["tokens_used_month"] == 2000
    if channel == "dev":
        quota.check_token_quota(db_session)
    else:
        assert quota.current_entitlements(db_session)["tokens_left_month"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "writer", ["summary", "review", "outcome", "variant", "interview", "profile"]
)
async def test_inflight_provider_usage_keeps_original_owner(
    db_session, account_keys, monkeypatch, writer
):
    db = db_session
    activate(db, account_keys, "A")
    started, finish = asyncio.Event(), asyncio.Event()

    async def complete(*args, **kwargs):
        started.set()
        await finish.wait()
        return "Useful answer"

    monkeypatch.setattr(provider_adapter, "complete", complete)
    monkeypatch.setattr(
        provider_adapter, "pop_last_usage", lambda: {"prompt_tokens": 123, "completion_tokens": 7}
    )
    monkeypatch.setattr(chat, "_resolve_chat", lambda *a, **kw: ("offline", "test", "test"))
    if writer == "summary":
        operation = chat.meeting_summary(chat.MeetingPayload(transcript="Example"), db)
    elif writer == "review":
        operation = chat.interview_review(chat.MeetingPayload(transcript="Example"), db)
    elif writer == "outcome":
        operation = chat.interview_outcome(chat.InterviewOutcomePayload(transcript="Example"), db)
    elif writer == "variant":
        operation = chat.answer_variant(
            chat.AnswerVariantPayload(question="Example?", answer="Useful answer", variant="short"),
            db,
        )
    elif writer == "interview":
        operation = chat.interview(chat.InterviewPayload(question="Example?"), db)
    else:
        db.add(Document(kind="resume", title="r", raw_text="Python developer"))
        db.commit()
        operation = candidate_profile.refresh_profile_pack(db, force=True)
    task = asyncio.create_task(operation)
    await asyncio.wait_for(started.wait(), 2)
    activate(db, account_keys, "B")
    finish.set()
    await task
    usage = db.query(ApiUsage).one()
    assert (usage.user_id, usage.tokens_in, usage.tokens_out) == ("A", 123, 7)
    assert quota.current_entitlements(db)["tokens_left_month"] == 2000
    assert activate(db, account_keys, "A")["tokens_left_month"] == 1870


@pytest.mark.asyncio
async def test_analysis_and_repair_charge_starting_account_after_switch(
    db_session, account_keys, monkeypatch
):
    from test_session_analysis import VALID_ANALYSIS

    db = db_session
    activate(db, account_keys, "A")
    session = InterviewSession(mode="interview")
    db.add(session)
    db.flush()
    db.add(Transcript(session_id=session.id, speaker="me", text="I test APIs."))
    db.commit()
    calls = 0

    async def complete(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            activate(db, account_keys, "B")
            return "invalid response to exercise repair"
        return json.dumps(VALID_ANALYSIS)

    monkeypatch.setattr(provider_adapter, "complete", complete)
    monkeypatch.setattr(
        provider_adapter, "pop_last_usage", lambda: {"prompt_tokens": 123, "completion_tokens": 7}
    )
    await analyze_session(db, session, "en")
    assert [row.user_id for row in db.query(ApiUsage).all()] == ["A", "A"]
    assert quota.current_entitlements(db)["tokens_left_month"] == 2000
    assert activate(db, account_keys, "A")["tokens_left_month"] == 1740


@pytest.mark.asyncio
@pytest.mark.parametrize("writer", ["chat", "interview", "screen", "structured_screen"])
async def test_stream_writer_keeps_owner_captured_before_response_iteration(
    db_session, account_keys, monkeypatch, writer
):
    db = db_session
    activate(db, account_keys, "A")

    async def stream(*args, **kwargs):
        yield "Useful answer"

    async def complete(*args, **kwargs):
        # Invalid extraction still consumes provider tokens; the actual pipeline
        # must record completed usage on its failure path.
        return "invalid extraction"

    monkeypatch.setattr(provider_adapter, "stream_chat", stream)
    monkeypatch.setattr(provider_adapter, "complete", complete)
    monkeypatch.setattr(
        provider_adapter, "pop_last_usage", lambda: {"prompt_tokens": 123, "completion_tokens": 7}
    )
    monkeypatch.setattr(chat, "_resolve_chat", lambda *a, **kw: ("offline", "test", "test"))
    if writer == "chat":
        response = await chat.chat(chat.ChatPayload(message="Example"), db)
    elif writer == "interview":
        session = InterviewSession(mode="interview")
        db.add(session)
        db.commit()
        # Route owns and closes this separate isolated DB session.
        from sqlalchemy.orm import Session

        monkeypatch.setattr(chat, "SessionLocal", lambda: Session(db.get_bind()))
        response = await chat.interview_stream(
            chat.InterviewPayload(question="Example?", session_id=session.id, model="test"), db
        )
    else:
        response = await chat.screen_assist_stream(
            chat.ScreenAssistPayload(
                image="aGVsbG8=",
                question="Explain",
                task_action="new",
                structured_screen=writer == "structured_screen",
            ),
            db,
        )
    activate(db, account_keys, "B")
    events = [chunk async for chunk in response.body_iterator]
    assert events
    rows = db.query(ApiUsage).all()
    assert len(rows) == 1
    assert rows[0].user_id == "A"
    assert rows[0].tokens_in >= 123
    assert quota.current_entitlements(db)["tokens_left_month"] == 2000
