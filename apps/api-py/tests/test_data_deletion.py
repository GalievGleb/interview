"""Local-content deletion regressions against isolated SQLite databases."""

import asyncio
import json
import sqlite3
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session, sessionmaker

from app.core.errors import AppError
from app.db.models import (
    Answer,
    AnswerFeedback,
    AnswerLatency,
    ApiUsage,
    AppMeta,
    Base,
    DocChunk,
    Document,
    InterviewSession,
    MockSession,
    SessionAssessment,
    SessionDiagnostic,
    Transcript,
    User,
)
from app.routers.usage import delete_all_data
from app.services import candidate_profile, provider_adapter, quota, rag_service

PRIVATE_MARKER = "PRIVATE_DELETION_MARKER"
USAGE_OWNER = "isolated-acceptance-account"


@pytest.fixture
def deletion_database(tmp_path):
    """Separate WAL connections matching the production SQLite writer model."""
    path = tmp_path / "deletion.sqlite"
    engine = create_engine(f"sqlite:///{path}", connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def configure(connection, _record):
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=5000")

    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    yield sessions, path, engine
    engine.dispose()


def _seed_private_content(db: Session, *, usage_owner: str = USAGE_OWNER) -> None:
    user = User(id="local-user", display_name=f"Gleb {PRIVATE_MARKER}", privacy_mode=True)
    document = Document(
        user_id=user.id,
        kind="resume",
        title=f"Resume {PRIVATE_MARKER}",
        raw_text=f"Biography {PRIVATE_MARKER}",
    )
    interview = InterviewSession(
        user_id=user.id,
        mode="interview",
        title=f"Interview {PRIVATE_MARKER}",
        summary=f"Summary {PRIVATE_MARKER}",
    )
    db.add_all([user, document, interview])
    db.flush()
    db.add_all(
        [
            DocChunk(
                document_id=document.id,
                chunk_index=0,
                text=f"Chunk {PRIVATE_MARKER}",
                embedding="[1.0, 0.0]",
            ),
            Transcript(
                session_id=interview.id,
                speaker="me",
                text=f"Transcript {PRIVATE_MARKER}",
            ),
            Answer(
                session_id=interview.id,
                question=f"Question {PRIVATE_MARKER}",
                answer_spoken=f"Answer {PRIVATE_MARKER}",
            ),
            SessionAssessment(
                session_id=interview.id,
                analysis_json=json.dumps(
                    {
                        "interviewType": "technical",
                        "answerReviews": [
                            {
                                "question": f"Question {PRIVATE_MARKER}",
                                "candidateAnswer": f"Answer {PRIVATE_MARKER}",
                            }
                        ],
                    }
                ),
                markdown=f"Assessment {PRIVATE_MARKER}",
            ),
            SessionDiagnostic(
                session_id=interview.id,
                payload_json=json.dumps({"raw": f"Diagnostic {PRIVATE_MARKER}"}),
            ),
            MockSession(
                id="private-practice",
                status="complete",
                started_at=1,
                updated_at=2,
                payload=json.dumps({"answer": f"Practice {PRIVATE_MARKER}"}),
            ),
            AnswerFeedback(
                verdict="down",
                question=f"Feedback question {PRIVATE_MARKER}",
                answer=f"Feedback answer {PRIVATE_MARKER}",
                raw_transcript=f"Feedback transcript {PRIVATE_MARKER}",
            ),
            AnswerLatency(stt_ms=111, llm_first_ms=222, llm_total_ms=333, total_ms=444),
            ApiUsage(
                user_id=usage_owner,
                provider="offline",
                kind="chat",
                tokens_in=70,
                tokens_out=30,
            ),
        ]
    )
    metadata = {
        "candidate_profile_pack": json.dumps({"content": f"Profile {PRIVATE_MARKER}"}),
        "first_run_at": "2026-09-01T00:00:00",
        "install_id": "installation-identity",
        "live_seconds_used": "123.5",
        "technical_runtime_preference": "keep-this-value",
    }
    for key, value in metadata.items():
        if db.get(AppMeta, key) is None:
            db.add(AppMeta(key=key, value=value))
    db.commit()


def _content_counts(db: Session) -> dict[str, int]:
    return {
        model.__tablename__: db.query(model).count()
        for model in (
            SessionAssessment,
            SessionDiagnostic,
            Answer,
            Transcript,
            MockSession,
            AnswerFeedback,
            AnswerLatency,
            DocChunk,
            Document,
            InterviewSession,
        )
    }


def test_delete_route_removes_all_local_content_without_resetting_quota_or_identity(
    client, db_session, signed_account, monkeypatch
):
    monkeypatch.setenv("SKILLCUE_BUILD_CHANNEL", "alpha")
    _seed_private_content(db_session)
    before_usage = quota.month_tokens_used(db_session)
    preserved_meta = {
        row.key: row.value
        for row in db_session.query(AppMeta).all()
        if row.key != candidate_profile.META_KEY
    }

    response = client.delete("/data")

    assert response.status_code == 200
    assert response.json() == {"deleted": True}
    db_session.expire_all()
    assert set(_content_counts(db_session).values()) == {0}
    user = db_session.get(User, "local-user")
    assert user is not None
    assert (user.display_name, user.privacy_mode) == (None, True)
    assert db_session.get(AppMeta, candidate_profile.META_KEY) is None
    remaining_meta = {row.key: row.value for row in db_session.query(AppMeta).all()}
    assert remaining_meta.items() >= preserved_meta.items()
    usage = db_session.query(ApiUsage).one()
    assert (usage.user_id, usage.tokens_in, usage.tokens_out) == (USAGE_OWNER, 70, 30)
    assert quota.month_tokens_used(db_session) == before_usage == 100

    visible_payloads = [
        client.get("/documents").json(),
        client.get("/documents/profile-pack").json(),
        client.get("/sessions").json(),
        client.get("/sessions/development-profile").json(),
        client.get("/mock-sessions").json(),
        client.get("/feedback/summary").json(),
        client.get("/latency/summary").json(),
    ]
    assert PRIVATE_MARKER not in json.dumps(visible_payloads, ensure_ascii=False)
    assert visible_payloads[0] == {"documents": []}
    assert visible_payloads[2] == {"sessions": []}
    assert visible_payloads[4] == {"sessions": []}
    assert visible_payloads[5]["recent_downvotes"] == []
    assert visible_payloads[6]["count"] == 0


def test_delete_holds_document_writer_slot_before_mutating_content(deletion_database):
    sessions, path, engine = deletion_database
    observed_writer_lock = []
    with sessions() as seed:
        seed.add(Document(kind="notes", title="private", raw_text=PRIVATE_MARKER))
        seed.commit()

    @event.listens_for(engine, "after_cursor_execute")
    def check_writer_slot(_conn, _cursor, statement, _parameters, _context, _executemany):
        if statement.strip().upper() != "BEGIN IMMEDIATE":
            return
        with sqlite3.connect(path, timeout=0) as contender:
            contender.execute("PRAGMA busy_timeout=0")
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                contender.execute("BEGIN IMMEDIATE")
        observed_writer_lock.append(True)

    try:
        with sessions() as wipe:
            assert delete_all_data(wipe) == {"deleted": True}
    finally:
        event.remove(engine, "after_cursor_execute", check_writer_slot)

    assert observed_writer_lock == [True]


@pytest.mark.parametrize("failure_stage", ["delete", "commit"])
def test_delete_failure_rolls_back_every_content_change(
    deletion_database, monkeypatch, failure_stage
):
    sessions, _path, engine = deletion_database
    with sessions() as seed:
        _seed_private_content(seed)
        before_counts = _content_counts(seed)

    with sessions() as wipe:
        listener = None
        if failure_stage == "delete":

            def fail_mid_delete(_conn, _cursor, statement, _parameters, _context, _executemany):
                if statement.lstrip().upper().startswith("DELETE FROM ANSWER_FEEDBACK"):
                    raise RuntimeError("controlled delete failure")

            listener = fail_mid_delete
            event.listen(engine, "before_cursor_execute", listener)
        else:
            monkeypatch.setattr(
                wipe,
                "commit",
                lambda: (_ for _ in ()).throw(RuntimeError("controlled commit failure")),
            )
        try:
            with pytest.raises(RuntimeError, match=f"controlled {failure_stage} failure"):
                delete_all_data(wipe)
        finally:
            if listener is not None:
                event.remove(engine, "before_cursor_execute", listener)

        assert wipe.in_transaction() is False
        wipe.expire_all()
        assert _content_counts(wipe) == before_counts
        assert wipe.get(User, "local-user").display_name == f"Gleb {PRIVATE_MARKER}"
        assert wipe.get(AppMeta, candidate_profile.META_KEY) is not None
        assert wipe.get(AppMeta, candidate_profile.CONTENT_DELETION_REVISION_KEY) is None
        assert wipe.query(ApiUsage).count() == 1


@pytest.mark.asyncio
async def test_deferred_index_cannot_resurrect_content_after_full_wipe(
    deletion_database, monkeypatch
):
    sessions, _path, _engine = deletion_database
    started = asyncio.Event()
    finish = asyncio.Event()

    async def deferred_embed(_texts):
        started.set()
        await finish.wait()
        return [[1.0, 0.0]]

    monkeypatch.setattr(provider_adapter, "embed", deferred_embed)
    with sessions() as seed:
        seed.add(Document(kind="resume", title="private", raw_text=PRIVATE_MARKER))
        seed.commit()

    with sessions() as generation, sessions() as wipe:
        document = generation.query(Document).one()
        task = asyncio.create_task(rag_service.index_document(generation, document))
        await asyncio.wait_for(started.wait(), 2)
        assert delete_all_data(wipe) == {"deleted": True}
        finish.set()
        with pytest.raises(AppError, match="Document not found"):
            await asyncio.wait_for(task, 2)

    with sessions() as check:
        assert check.query(Document).count() == 0
        assert check.query(DocChunk).count() == 0


@pytest.mark.asyncio
async def test_deferred_profile_generation_after_wipe_discards_content_and_counts_usage_once(
    deletion_database, monkeypatch
):
    sessions, _path, _engine = deletion_database
    started = asyncio.Event()
    finish = asyncio.Event()

    async def deferred_complete(*_args, **_kwargs):
        started.set()
        await finish.wait()
        return f"Generated {PRIVATE_MARKER}"

    monkeypatch.setattr(provider_adapter, "complete", deferred_complete)
    monkeypatch.setattr(
        provider_adapter,
        "pop_last_usage",
        lambda: {"prompt_tokens": 123, "completion_tokens": 7},
    )
    monkeypatch.setattr(
        candidate_profile.model_router, "resolve_model", lambda *_a, **_k: ("m", "test")
    )
    monkeypatch.setattr(
        candidate_profile,
        "load_preferences",
        lambda: SimpleNamespace(models_cache=[], provider="offline"),
    )
    monkeypatch.setattr(quota, "check_token_quota", lambda _db: None)
    monkeypatch.setattr(quota, "capture_usage_account_id", lambda _db: "account-a")

    with sessions() as seed:
        seed.add(Document(kind="resume", title="private", raw_text=PRIVATE_MARKER))
        seed.add(
            AppMeta(
                key=candidate_profile.META_KEY,
                value=json.dumps({"hash": "old", "content": f"Old {PRIVATE_MARKER}"}),
            )
        )
        seed.commit()

    with sessions() as generation, sessions() as wipe:
        task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation, force=True))
        await asyncio.wait_for(started.wait(), 2)
        assert delete_all_data(wipe) == {"deleted": True}
        finish.set()
        status = await asyncio.wait_for(task, 2)
        assert status["exists"] is False
        assert status["hasResume"] is False

    with sessions() as check:
        assert check.query(Document).count() == 0
        assert check.get(AppMeta, candidate_profile.META_KEY) is None
        usage = check.query(ApiUsage).one()
        assert (usage.user_id, usage.tokens_in, usage.tokens_out) == ("account-a", 123, 7)


@pytest.mark.asyncio
async def test_wipe_revision_discards_pending_profile_when_same_sources_reappear(
    deletion_database, monkeypatch
):
    sessions, _path, _engine = deletion_database
    started = asyncio.Event()
    finish = asyncio.Event()

    async def deferred_complete(*_args, **_kwargs):
        started.set()
        await finish.wait()
        return "Generated biography from before the wipe"

    monkeypatch.setattr(provider_adapter, "complete", deferred_complete)
    monkeypatch.setattr(
        provider_adapter,
        "pop_last_usage",
        lambda: {"prompt_tokens": 123, "completion_tokens": 7},
    )
    monkeypatch.setattr(
        candidate_profile.model_router,
        "resolve_model",
        lambda *_a, **_k: ("m", "test"),
    )
    monkeypatch.setattr(
        candidate_profile,
        "load_preferences",
        lambda: SimpleNamespace(models_cache=[], provider="offline"),
    )
    monkeypatch.setattr(quota, "check_token_quota", lambda _db: None)
    monkeypatch.setattr(quota, "capture_usage_account_id", lambda _db: "account-a")

    with sessions() as seed:
        seed.add(Document(kind="resume", title="private", raw_text=PRIVATE_MARKER))
        seed.add(
            AppMeta(
                key=candidate_profile.CONTENT_DELETION_REVISION_KEY,
                value="revision-before-wipe",
            )
        )
        seed.commit()

    with sessions() as generation, sessions() as wipe, sessions() as replacement:
        task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation, force=True))
        await asyncio.wait_for(started.wait(), 2)
        assert delete_all_data(wipe) == {"deleted": True}
        replacement.add(Document(kind="resume", title="new copy", raw_text=PRIVATE_MARKER))
        replacement.commit()
        finish.set()
        status = await asyncio.wait_for(task, 2)
        assert status["exists"] is False
        assert status["hasResume"] is True

    with sessions() as check:
        assert check.query(Document).count() == 1
        assert check.get(AppMeta, candidate_profile.META_KEY) is None
        assert check.query(ApiUsage).count() == 1


@pytest.mark.asyncio
async def test_wipe_during_initial_source_capture_invalidates_profile_generation(
    deletion_database, monkeypatch
):
    sessions, _path, _engine = deletion_database
    original_source_texts = candidate_profile._source_texts
    source_reads = 0

    def wipe_after_first_source_read(db):
        nonlocal source_reads
        sources = original_source_texts(db)
        source_reads += 1
        if source_reads == 1:
            with sessions() as wipe:
                assert delete_all_data(wipe) == {"deleted": True}
            with sessions() as replacement:
                replacement.add(Document(kind="resume", title="new copy", raw_text=PRIVATE_MARKER))
                replacement.commit()
        return sources

    async def complete(*_args, **_kwargs):
        return "Generated biography from before the wipe"

    monkeypatch.setattr(candidate_profile, "_source_texts", wipe_after_first_source_read)
    monkeypatch.setattr(provider_adapter, "complete", complete)
    monkeypatch.setattr(
        provider_adapter,
        "pop_last_usage",
        lambda: {"prompt_tokens": 123, "completion_tokens": 7},
    )
    monkeypatch.setattr(
        candidate_profile.model_router,
        "resolve_model",
        lambda *_a, **_k: ("m", "test"),
    )
    monkeypatch.setattr(
        candidate_profile,
        "load_preferences",
        lambda: SimpleNamespace(models_cache=[], provider="offline"),
    )
    monkeypatch.setattr(quota, "check_token_quota", lambda _db: None)
    monkeypatch.setattr(quota, "capture_usage_account_id", lambda _db: "account-a")

    with sessions() as seed:
        seed.add(Document(kind="resume", title="private", raw_text=PRIVATE_MARKER))
        seed.add(
            AppMeta(
                key=candidate_profile.CONTENT_DELETION_REVISION_KEY,
                value="revision-before-wipe",
            )
        )
        seed.commit()

    with sessions() as generation:
        status = await candidate_profile.refresh_profile_pack(generation, force=True)
        assert status["exists"] is False
        assert status["hasResume"] is True

    with sessions() as check:
        assert check.query(Document).count() == 1
        assert check.get(AppMeta, candidate_profile.META_KEY) is None
        usage = check.query(ApiUsage).one()
        assert (usage.user_id, usage.tokens_in, usage.tokens_out) == ("account-a", 123, 7)
