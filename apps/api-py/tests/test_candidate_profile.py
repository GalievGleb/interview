"""Candidate profile pack: cache behaviour + live prompt formatting.

The live path may only READ the cache (never call the LLM), and the rewritten
INTERVIEW_PROMPT_STREAM must accept every kwarg chat.py passes — a placeholder
mismatch would crash every live answer at runtime.
"""

import asyncio
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

from app.db.models import ApiUsage, AppMeta, Base, Document
from app.prompts.candidate_profile import PROFILE_PACK_FALLBACK, PROFILE_PACK_HEADER
from app.prompts.interview_fast import INTERVIEW_PROMPT_STREAM, LIVE_SYSTEM_PROMPT
from app.services import candidate_profile


@pytest.fixture
def profile_database(tmp_path):
    """Separate connections with the production WAL/busy-timeout configuration."""
    path = tmp_path / "profile.sqlite"
    engine = create_engine(f"sqlite:///{path}", connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def configure(connection, record):
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA busy_timeout=5000")

    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine, autoflush=False)
    with sessions() as seed:
        seed.add(Document(kind="resume", title="r", raw_text="Python developer"))
        seed.commit()
    yield sessions, path
    engine.dispose()


@pytest.fixture
def deferred_profile(monkeypatch):
    from app.services import model_router, provider_adapter, quota

    state = SimpleNamespace(started=asyncio.Event(), finish=asyncio.Event(), owner="A")

    async def complete(*args, **kwargs):
        state.started.set()
        await state.finish.wait()
        return "Generated profile"

    monkeypatch.setattr(provider_adapter, "complete", complete)
    monkeypatch.setattr(
        provider_adapter, "pop_last_usage", lambda: {"prompt_tokens": 123, "completion_tokens": 7}
    )
    monkeypatch.setattr(model_router, "resolve_model", lambda *a, **k: ("m", "test"))
    monkeypatch.setattr(
        candidate_profile,
        "load_preferences",
        lambda: SimpleNamespace(models_cache=[], provider="offline"),
    )
    monkeypatch.setattr(quota, "check_token_quota", lambda db: None)
    monkeypatch.setattr(quota, "capture_usage_account_id", lambda db: state.owner)
    return state


@pytest.mark.parametrize("force", [False, True])
async def test_pending_generation_preserves_new_manual_edit(
    profile_database, deferred_profile, force
):
    sessions, _ = profile_database
    with sessions() as generation, sessions() as edit:
        if force:
            candidate_profile.save_user_pack(edit, "Manual profile before refresh")
        task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation, force=force))
        await asyncio.wait_for(deferred_profile.started.wait(), 2)
        candidate_profile.save_user_pack(edit, "Manual profile edited during generation")
        saved = edit.get(AppMeta, candidate_profile.META_KEY).value
        deferred_profile.owner = "B"
        deferred_profile.finish.set()
        status = await asyncio.wait_for(task, 2)

    with sessions() as check:
        assert check.get(AppMeta, candidate_profile.META_KEY).value == saved
        assert status["userEdited"] is True
        usage = check.query(ApiUsage).one()
        assert (usage.user_id, usage.tokens_in, usage.tokens_out) == ("A", 123, 7)


@pytest.mark.parametrize("change", ["replace", "delete"])
@pytest.mark.parametrize("existing_pack", [False, True])
async def test_pending_generation_discards_superseded_sources(
    profile_database, deferred_profile, change, existing_pack
):
    sessions, _ = profile_database
    previous = '{"hash":"old", "content":"Previous profile"}'
    with sessions() as generation, sessions() as edit:
        if existing_pack:
            edit.add(AppMeta(key=candidate_profile.META_KEY, value=previous))
            edit.commit()
        # Keep ORM identities alive as well as the session across the provider await.
        original_document = generation.query(Document).one()
        original_cache = generation.get(AppMeta, candidate_profile.META_KEY)
        task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation))
        await asyncio.wait_for(deferred_profile.started.wait(), 2)
        document = edit.query(Document).one()
        if change == "delete":
            edit.delete(document)
        else:
            document.raw_text = "Changed source: Go developer"
        edit.commit()
        deferred_profile.finish.set()
        status = await asyncio.wait_for(task, 2)
        assert original_document is not None
        assert bool(original_cache) == existing_pack

    with sessions() as check:
        row = check.get(AppMeta, candidate_profile.META_KEY)
        assert (row.value if row else None) == (previous if existing_pack else None)
        assert status["exists"] is existing_pack
        assert status["stale"] is existing_pack
        assert status["hasResume"] is (change == "replace")
        usage = check.query(ApiUsage).one()
        assert (usage.user_id, usage.tokens_in, usage.tokens_out) == ("A", 123, 7)


async def test_force_replaces_unchanged_manual_pack_with_original_json_encoding(
    profile_database, deferred_profile
):
    sessions, _ = profile_database
    with sessions() as generation, sessions() as edit:
        # A valid cache need not have been written with json.dumps' current settings.
        edit.add(
            AppMeta(
                key=candidate_profile.META_KEY,
                value=' { "content" : "\\u041fрофиль", "user_edited" : true, "hash" : "old" } ',
            )
        )
        edit.commit()
        task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation, force=True))
        await asyncio.wait_for(deferred_profile.started.wait(), 2)
        deferred_profile.finish.set()
        status = await asyncio.wait_for(task, 2)
        assert candidate_profile.get_pack_content(generation) == "Generated profile"
        assert status["userEdited"] is False
        assert status["stale"] is False
        assert generation.query(ApiUsage).count() == 1


async def test_manual_resave_in_same_second_cancels_pending_force(
    profile_database, deferred_profile, monkeypatch
):
    sessions, _ = profile_database
    monkeypatch.setattr(candidate_profile.time, "time", lambda: 1000)
    with sessions() as generation, sessions() as edit:
        candidate_profile.save_user_pack(edit, "The same manually chosen profile")
        task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation, force=True))
        await asyncio.wait_for(deferred_profile.started.wait(), 2)
        candidate_profile.save_user_pack(edit, "The same manually chosen profile")
        deferred_profile.finish.set()
        status = await asyncio.wait_for(task, 2)
        assert candidate_profile.get_pack_content(generation) == "The same manually chosen profile"
        assert status["userEdited"] is True
        assert generation.query(ApiUsage).count() == 1


@pytest.mark.parametrize("existing_pack", [False, True])
async def test_final_source_validation_and_publish_hold_sqlite_writer_lock(
    profile_database, deferred_profile, monkeypatch, existing_pack
):
    sessions, path = profile_database
    source_texts = candidate_profile._source_texts
    checked = False
    saves = []
    write_attempted = Event()

    with sessions() as seed:
        if existing_pack:
            seed.add(
                AppMeta(
                    key=candidate_profile.META_KEY,
                    value='{"content":"Previous profile", "hash":"old"}',
                )
            )
            seed.commit()

        @event.listens_for(seed.get_bind(), "before_cursor_execute")
        def manual_write_started(conn, cursor, statement, parameters, context, executemany):
            if statement.startswith(("INSERT INTO app_meta", "UPDATE app_meta")) and any(
                "Threadpool edit" in str(value) for value in parameters
            ):
                write_attempted.set()

    def manual_save():
        with sessions() as edit:
            candidate_profile.save_user_pack(edit, "Threadpool edit during final validation")

    with ThreadPoolExecutor(max_workers=1) as workers:

        def checked_source_texts(db):
            nonlocal checked
            sources = source_texts(db)
            if deferred_profile.finish.is_set() and not checked:
                checked = True
                # A second connection must be unable to acquire the writer slot at
                # this validation boundary; no-await or expire_all alone cannot do it.
                with sqlite3.connect(path, timeout=0) as contender:
                    with pytest.raises(sqlite3.OperationalError, match="locked"):
                        contender.execute("BEGIN IMMEDIATE")
                saves.append(workers.submit(manual_save))
                assert write_attempted.wait(timeout=2), "Manual save did not reach its write"
            return sources

        monkeypatch.setattr(candidate_profile, "_source_texts", checked_source_texts)
        with sessions() as generation:
            task = asyncio.create_task(candidate_profile.refresh_profile_pack(generation))
            await asyncio.wait_for(deferred_profile.started.wait(), 2)
            deferred_profile.finish.set()
            await asyncio.wait_for(task, 2)
        assert checked
        saves[0].result(timeout=5)

    with sessions() as check:
        assert (
            candidate_profile.get_pack_content(check) == "Threadpool edit during final validation"
        )
        assert candidate_profile.pack_status(check)["userEdited"] is True
        assert check.query(ApiUsage).count() == 1


def test_get_profile_block_without_cache_returns_fallback(db_session):
    assert candidate_profile.get_profile_block(db_session) == PROFILE_PACK_FALLBACK


def test_get_profile_block_serves_cached_pack_with_header(db_session):
    db_session.add(Document(kind="resume", title="r", raw_text="Python developer"))
    db_session.commit()
    resume, legend, vacancy = candidate_profile._source_texts(db_session)
    db_session.add(
        AppMeta(
            key=candidate_profile.META_KEY,
            value=json.dumps(
                {
                    "hash": candidate_profile._source_hash(resume, legend, vacancy),
                    "content": "CANDIDATE PROFILE:\n- Python developer",
                    "model": "test",
                    "generated_at": 1,
                }
            ),
        )
    )
    db_session.commit()

    block = candidate_profile.get_profile_block(db_session)
    assert block.startswith(PROFILE_PACK_HEADER)
    assert "Python developer" in block


def test_stale_pack_still_served(db_session):
    """Documents changed after generation → the old pack is still the user's own
    facts, so it must be served (generation catches up in the background)."""
    db_session.add(
        AppMeta(
            key=candidate_profile.META_KEY,
            value=json.dumps({"hash": "outdated", "content": "OLD PACK", "generated_at": 1}),
        )
    )
    db_session.add(Document(kind="resume", title="r", raw_text="new resume text"))
    db_session.commit()

    assert "OLD PACK" in candidate_profile.get_profile_block(db_session)
    status = candidate_profile.pack_status(db_session)
    assert status["exists"] is True
    assert status["stale"] is True


def test_corrupt_cache_falls_back(db_session):
    db_session.add(AppMeta(key=candidate_profile.META_KEY, value="not json"))
    db_session.commit()
    assert candidate_profile.get_profile_block(db_session) == PROFILE_PACK_FALLBACK


def test_refresh_without_documents_clears_pack(db_session):
    db_session.add(
        AppMeta(
            key=candidate_profile.META_KEY,
            value=json.dumps({"hash": "h", "content": "OLD", "generated_at": 1}),
        )
    )
    db_session.commit()

    status = asyncio.run(candidate_profile.refresh_profile_pack(db_session))
    assert status["exists"] is False
    assert candidate_profile.get_profile_block(db_session) == PROFILE_PACK_FALLBACK


def test_user_edited_pack_survives_background_refresh(db_session):
    """Правка пользователя — источник истины: фоновый refresh её не затирает."""
    db_session.add(Document(kind="resume", title="r", raw_text="Python developer"))
    db_session.commit()

    status = candidate_profile.save_user_pack(db_session, "МОЙ ПРОФИЛЬ: senior Python.")
    assert status["exists"] is True
    assert status["userEdited"] is True

    # Фоновая регенерация (не force) должна выйти, не тронув правки —
    # LLM здесь не замокан, так что дойди она до генерации, тест бы упал.
    status = asyncio.run(candidate_profile.refresh_profile_pack(db_session))
    assert status["userEdited"] is True
    assert "МОЙ ПРОФИЛЬ" in candidate_profile.get_pack_content(db_session)


def test_profile_pack_http_roundtrip(client):
    res = client.put(
        "/documents/profile-pack",
        json={"content": "CANDIDATE PROFILE: QA engineer, Python, pytest."},
    )
    assert res.status_code == 200, res.text
    assert res.json()["userEdited"] is True

    got = client.get("/documents/profile-pack")
    assert got.status_code == 200
    assert "QA engineer" in got.json()["content"]

    too_short = client.put("/documents/profile-pack", json={"content": "hi"})
    assert too_short.status_code == 400


def test_live_prompt_formats_with_all_chat_kwargs():
    """Mirror of the kwargs chat.py passes — KeyError here means live is broken."""
    prompt = INTERVIEW_PROMPT_STREAM.format(
        resume="(нет)",
        vacancy="(нет)",
        legend="(нет)",
        candidate_profile=PROFILE_PACK_FALLBACK,
        question="Что такое ООП?",
        raw_question="что такое ооп",
        glossary_corrected="Что такое ООП?",
        ambiguity="(none)",
        resolved_follow_up_question="Что такое ООП?",
        previous_topic="(none)",
        question_intent="technical_definition",
        answer_strategy="answer the theory directly",
        resume_context_level="none",
        resume_context_used="false",
        resume_context_reason="theory question",
        domain_hints="(none)",
    )
    assert "Что такое ООП?" in prompt
    assert PROFILE_PACK_FALLBACK in prompt


def test_live_system_prompt_is_depersonalized():
    """The system prompt must not carry any concrete candidate's biography."""
    for marker in ("Сбер", "ГЕОМИКС", "600", "QA Automation Engineer (Python)"):
        assert marker not in LIVE_SYSTEM_PROMPT


def test_concurrent_refresh_serialized_to_one_llm_call(monkeypatch):
    """Резюме+легенда, добавленные подряд, рождают два фоновых пересбора. Лок
    обязан сериализовать их: ровно ОДИН LLM-вызов (второй видит свежий пак и
    пропускает), а итоговый пак — полный (с легендой), а не затёртый гонкой."""
    import types

    from conftest import TestingSessionLocal

    from app.services import model_router, provider_adapter, quota

    seed = TestingSessionLocal()
    seed.add(Document(kind="resume", title="r", raw_text="Python developer, 5 лет"))
    seed.add(Document(kind="legend", title="l", raw_text="Легенда: проект Феникс"))
    seed.commit()
    seed.close()

    calls = {"n": 0}

    async def fake_complete(messages, provider=None, model=None, **kw):
        calls["n"] += 1
        await asyncio.sleep(0.05)  # окно, чтобы второй пересбор успел войти в лок
        return "CANDIDATE PROFILE:\n- Python developer\n- проект Феникс"

    monkeypatch.setattr(provider_adapter, "complete", fake_complete)
    monkeypatch.setattr(provider_adapter, "pop_last_usage", lambda: {})
    monkeypatch.setattr(model_router, "resolve_model", lambda *a, **k: ("m", "test"))
    monkeypatch.setattr(
        candidate_profile,
        "load_preferences",
        lambda: types.SimpleNamespace(models_cache=[], provider="openrouter"),
    )
    monkeypatch.setattr(quota, "check_token_quota", lambda db: None)

    async def run_two():
        s1, s2 = TestingSessionLocal(), TestingSessionLocal()
        try:
            await asyncio.gather(
                candidate_profile.refresh_profile_pack(s1),
                candidate_profile.refresh_profile_pack(s2),
            )
        finally:
            s1.close()
            s2.close()

    asyncio.run(run_two())

    assert calls["n"] == 1, "лок должен был дедупнуть второй пересбор"
    check = TestingSessionLocal()
    block = candidate_profile.get_profile_block(check)
    check.close()
    assert "проект Феникс" in block  # пак полный, легенда не потеряна
