import asyncio
import json
import threading

import pytest
from fastapi import BackgroundTasks
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import sessionmaker

from app.core.errors import AppError
from app.db.models import Base, DocChunk, Document
from app.routers import documents as documents_router
from app.services import provider_adapter, rag_service


@pytest.fixture
def wal_session_factory(tmp_path):
    database_path = (tmp_path / "rag-lifecycle.db").as_posix()
    engine = create_engine(
        f"sqlite:///{database_path}",
        connect_args={"check_same_thread": False},
    )

    @event.listens_for(engine, "connect")
    def configure_sqlite(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA busy_timeout=5000")
        cursor.close()

    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    with engine.connect() as connection:
        assert connection.execute(text("PRAGMA journal_mode")).scalar_one().lower() == "wal"
        assert connection.execute(text("PRAGMA busy_timeout")).scalar_one() == 5000
    try:
        yield factory
    finally:
        engine.dispose()


def create_document(db, raw_text: str, *, kind: str = "notes") -> Document:
    document = Document(kind=kind, title="Lifecycle test", raw_text=raw_text)
    db.add(document)
    db.commit()
    db.refresh(document)
    return document


async def deterministic_embeddings(texts: list[str]) -> list[list[float]]:
    return [[float(index + 1), 1.0] for index, _value in enumerate(texts)]


async def test_reindex_atomically_replaces_existing_chunks(db_session, monkeypatch) -> None:
    monkeypatch.setattr(provider_adapter, "embed", deterministic_embeddings)
    document = create_document(db_session, "A" * 900)

    assert await rag_service.index_document(db_session, document) == 2
    assert await rag_service.index_document(db_session, document) == 2

    rows = (
        db_session.query(DocChunk)
        .filter(DocChunk.document_id == document.id)
        .order_by(DocChunk.chunk_index)
        .all()
    )
    assert len(rows) == 2
    assert [row.text for row in rows] == ["A" * 800, "A" * 220]


async def test_empty_text_reindex_clears_existing_chunks(db_session, monkeypatch) -> None:
    monkeypatch.setattr(provider_adapter, "embed", deterministic_embeddings)
    document = create_document(db_session, "indexed content")
    assert await rag_service.index_document(db_session, document) == 1

    document.raw_text = ""
    db_session.commit()

    assert await rag_service.index_document(db_session, document) == 0
    assert db_session.query(DocChunk).filter_by(document_id=document.id).count() == 0


async def test_changed_source_does_not_publish_stale_chunks(
    wal_session_factory, monkeypatch
) -> None:
    embedding_started = asyncio.Event()
    allow_embedding_to_finish = asyncio.Event()

    async def deferred_embed(_texts: list[str]) -> list[list[float]]:
        embedding_started.set()
        await allow_embedding_to_finish.wait()
        return [[1.0, 0.0]]

    monkeypatch.setattr(provider_adapter, "embed", deferred_embed)
    db_a = wal_session_factory()
    db_b = wal_session_factory()
    db_check = wal_session_factory()
    try:
        document = create_document(db_a, "source before edit")
        db_a.add(
            DocChunk(
                document_id=document.id,
                chunk_index=0,
                text="previous published index",
                embedding=json.dumps([0.0, 1.0]),
            )
        )
        db_a.commit()

        pending = asyncio.create_task(rag_service.index_document(db_a, document))
        await embedding_started.wait()
        changed = db_b.query(Document).filter_by(id=document.id).one()
        changed.raw_text = "source after edit"
        db_b.commit()
        allow_embedding_to_finish.set()

        assert await pending == 0
        rows = db_check.query(DocChunk).filter_by(document_id=document.id).all()
        assert [row.text for row in rows] == ["previous published index"]
    finally:
        db_a.close()
        db_b.close()
        db_check.close()


async def test_delete_during_embedding_leaves_no_orphan_in_file_sqlite_wal(
    wal_session_factory, monkeypatch
) -> None:
    embedding_started = asyncio.Event()
    allow_embedding_to_finish = asyncio.Event()

    async def deferred_embed(_texts: list[str]) -> list[list[float]]:
        embedding_started.set()
        await allow_embedding_to_finish.wait()
        return [[1.0, 0.0]]

    monkeypatch.setattr(provider_adapter, "embed", deferred_embed)
    db_a = wal_session_factory()
    db_b = wal_session_factory()
    db_check = wal_session_factory()
    try:
        document = create_document(db_a, "deleted while embeddings wait")
        document_id = document.id
        pending = asyncio.create_task(rag_service.index_document(db_a, document))
        await embedding_started.wait()

        assert documents_router.delete_document(
            document_id, BackgroundTasks(), db_b
        ) == {"deleted": document_id}
        allow_embedding_to_finish.set()

        with pytest.raises(AppError) as raised:
            await pending
        assert raised.value.status_code == 404
        assert raised.value.code == "not_found"
        assert db_check.query(Document).filter_by(id=document_id).count() == 0
        assert db_check.query(DocChunk).filter_by(document_id=document_id).count() == 0
    finally:
        db_a.close()
        db_b.close()
        db_check.close()


async def test_delete_waits_for_active_index_writer_on_distinct_connections(
    wal_session_factory, monkeypatch
) -> None:
    monkeypatch.setattr(provider_adapter, "embed", deterministic_embeddings)
    engine = wal_session_factory.kw["bind"]
    publish_connection = engine.connect()
    delete_connection = engine.connect()
    assert (
        publish_connection.connection.driver_connection
        is not delete_connection.connection.driver_connection
    )

    publisher_holds_writer = threading.Event()
    allow_publisher_to_finish = threading.Event()
    delete_begin_attempted = threading.Event()
    delete_writer_acquired = threading.Event()

    def hold_publisher_after_chunk_delete(
        _connection, _cursor, statement, _parameters, _context, _executemany
    ) -> None:
        if statement.lstrip().upper().startswith("DELETE FROM DOC_CHUNKS"):
            publisher_holds_writer.set()
            if not allow_publisher_to_finish.wait(timeout=5):
                raise TimeoutError("publisher barrier was not released")

    def mark_delete_begin_attempt(
        _connection, _cursor, statement, _parameters, _context, _executemany
    ) -> None:
        if statement.strip().upper() == "BEGIN IMMEDIATE":
            delete_begin_attempted.set()

    def mark_delete_writer_acquired(
        _connection, _cursor, statement, _parameters, _context, _executemany
    ) -> None:
        if statement.strip().upper() == "BEGIN IMMEDIATE":
            delete_writer_acquired.set()

    event.listen(publish_connection, "before_cursor_execute", hold_publisher_after_chunk_delete)
    event.listen(delete_connection, "before_cursor_execute", mark_delete_begin_attempt)
    event.listen(delete_connection, "after_cursor_execute", mark_delete_writer_acquired)

    publish_db = sessionmaker(bind=publish_connection, autoflush=False, autocommit=False)()
    delete_db = sessionmaker(bind=delete_connection, autoflush=False, autocommit=False)()
    publisher_task = None
    deleter_task = None
    try:
        document = create_document(publish_db, "writer ordering source")
        document_id = document.id
        publisher_task = asyncio.create_task(
            asyncio.to_thread(
                lambda: asyncio.run(rag_service.index_document(publish_db, document))
            )
        )
        assert await asyncio.to_thread(publisher_holds_writer.wait, 5)

        deleter_task = asyncio.create_task(
            asyncio.to_thread(
                documents_router.delete_document,
                document_id,
                BackgroundTasks(),
                delete_db,
            )
        )
        assert await asyncio.to_thread(delete_begin_attempted.wait, 5)
        assert not delete_writer_acquired.is_set()
        assert not deleter_task.done()

        allow_publisher_to_finish.set()
        assert await publisher_task == 1
        assert await deleter_task == {"deleted": document_id}
        assert delete_writer_acquired.is_set()

        db_check = wal_session_factory()
        try:
            assert db_check.query(Document).filter_by(id=document_id).count() == 0
            assert db_check.query(DocChunk).filter_by(document_id=document_id).count() == 0
        finally:
            db_check.close()
    finally:
        allow_publisher_to_finish.set()
        pending = [task for task in (publisher_task, deleter_task) if task is not None]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        publish_db.close()
        delete_db.close()
        publish_connection.close()
        delete_connection.close()


async def test_search_skips_corrupt_cached_vectors(db_session, monkeypatch) -> None:
    async def query_embedding(_texts: list[str]) -> list[list[float]]:
        return [[1.0, 0.0]]

    monkeypatch.setattr(provider_adapter, "embed", query_embedding)
    document = create_document(db_session, "retrieval source")
    for index, (chunk_text, embedding) in enumerate(
        [
            ("semantic winner", json.dumps([1.0, 0.0])),
            ("malformed cache", "not-json"),
            ("nonnumeric cache", json.dumps(["bad", 0.0])),
            ("nonfinite cache", json.dumps([float("nan"), 0.0])),
            ("wrong dimension cache", json.dumps([1.0])),
        ]
    ):
        db_session.add(
            DocChunk(
                document_id=document.id,
                chunk_index=index,
                text=chunk_text,
                embedding=embedding,
            )
        )
    db_session.commit()

    results = await rag_service.search(db_session, "unmatched query", top_k=5)

    assert [result["text"] for result in results] == ["semantic winner"]


async def test_search_uses_keyword_fallback_when_no_cached_vector_is_usable(
    db_session, monkeypatch
) -> None:
    async def query_embedding(_texts: list[str]) -> list[list[float]]:
        return [[1.0, 0.0]]

    monkeypatch.setattr(provider_adapter, "embed", query_embedding)
    document = create_document(db_session, "retrieval source")
    for index, (chunk_text, embedding) in enumerate(
        [
            ("needle appears here", "{"),
            ("nonnumeric value", json.dumps(["bad", 0.0])),
            ("nonfinite value", json.dumps([float("inf"), 0.0])),
            ("wrong dimension", json.dumps([1.0])),
        ]
    ):
        db_session.add(
            DocChunk(
                document_id=document.id,
                chunk_index=index,
                text=chunk_text,
                embedding=embedding,
            )
        )
    db_session.commit()

    results = await rag_service.search(db_session, "needle", top_k=5)

    assert [result["text"] for result in results] == ["needle appears here"]
    assert results[0]["score"] == 1.0


async def test_search_treats_oversized_json_integer_as_unavailable(
    db_session, monkeypatch
) -> None:
    async def query_embedding(_texts: list[str]) -> list[list[float]]:
        return [[1.0, 0.0]]

    monkeypatch.setattr(provider_adapter, "embed", query_embedding)
    document = create_document(db_session, "retrieval source")
    db_session.add(
        DocChunk(
            document_id=document.id,
            chunk_index=0,
            text="needle fallback survives oversized integer",
            embedding=json.dumps([10**400, 0]),
        )
    )
    db_session.commit()

    results = await rag_service.search(db_session, "needle", top_k=5)

    assert [result["text"] for result in results] == [
        "needle fallback survives oversized integer"
    ]
    assert results[0]["score"] == 1.0


@pytest.mark.parametrize(
    "query_vector",
    [
        ["bad", 0.0],
        [float("inf"), 0.0],
        [1.0],
    ],
)
async def test_search_uses_keyword_fallback_for_invalid_query_vector(
    db_session, monkeypatch, query_vector
) -> None:
    async def invalid_query_embedding(_texts: list[str]):
        return [query_vector]

    monkeypatch.setattr(provider_adapter, "embed", invalid_query_embedding)
    document = create_document(db_session, "retrieval source")
    db_session.add_all(
        [
            DocChunk(
                document_id=document.id,
                chunk_index=0,
                text="vector distractor",
                embedding=json.dumps([0.0, 1.0]),
            ),
            DocChunk(
                document_id=document.id,
                chunk_index=1,
                text="needle keyword match",
                embedding=json.dumps([1.0, 0.0]),
            ),
        ]
    )
    db_session.commit()

    results = await rag_service.search(db_session, "needle", top_k=5)

    assert [result["text"] for result in results] == ["needle keyword match"]
    assert results[0]["score"] == 1.0


async def test_search_preserves_keyword_fallback_when_embedding_fails(
    db_session, monkeypatch
) -> None:
    async def failed_embedding(_texts: list[str]) -> list[list[float]]:
        raise RuntimeError("controlled provider outage")

    monkeypatch.setattr(provider_adapter, "embed", failed_embedding)
    document = create_document(db_session, "retrieval source")
    db_session.add(
        DocChunk(
            document_id=document.id,
            chunk_index=0,
            text="needle survives provider outage",
            embedding=json.dumps([1.0, 0.0]),
        )
    )
    db_session.commit()

    results = await rag_service.search(db_session, "needle", top_k=5)

    assert [result["text"] for result in results] == ["needle survives provider outage"]
    assert results[0]["score"] == 1.0
