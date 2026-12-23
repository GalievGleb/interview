import io
import json
import logging
import math

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.db.models import DocChunk, Document
from app.services import provider_adapter

logger = logging.getLogger("rag")

CHUNK_SIZE = 800
CHUNK_OVERLAP = 120
MAX_PARSE_BYTES = 10 * 1024 * 1024
EMBED_BATCH_SIZE = 64


def parse_file(filename: str, content: bytes) -> str:
    if len(content) > MAX_PARSE_BYTES:
        raise ValueError("File is too large to parse")
    name = filename.lower()
    if name.endswith(".pdf"):
        return _parse_pdf(content)
    if name.endswith(".docx"):
        return _parse_docx(content)
    if name.endswith((".txt", ".md")):
        return content.decode("utf-8", errors="ignore")
    raise ValueError("Unsupported file type. Use PDF, DOCX, TXT or MD.")


def _parse_pdf(content: bytes) -> str:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(content))
    return "\n".join(page.extract_text() or "" for page in reader.pages)


def _parse_docx(content: bytes) -> str:
    import docx

    doc = docx.Document(io.BytesIO(content))
    return "\n".join(p.text for p in doc.paragraphs)


def chunk_text(text: str) -> list[str]:
    text = text.strip()
    if not text:
        return []
    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = start + CHUNK_SIZE
        chunks.append(text[start:end])
        start = end - CHUNK_OVERLAP
        if start < 0:
            start = 0
    return chunks


async def index_document(db: Session, document: Document) -> int:
    document_id = document.id
    source_text = document.raw_text or ""
    chunks = chunk_text(source_text)

    # A refresh may have opened a read transaction. Do not carry that
    # snapshot (or any lock) across the external embeddings await.
    db.rollback()

    embeddings: list[list[float] | None]
    if not chunks:
        embeddings = []
    else:
        try:
            embeddings = []
            for start in range(0, len(chunks), EMBED_BATCH_SIZE):
                batch = chunks[start : start + EMBED_BATCH_SIZE]
                batch_embeddings = await provider_adapter.embed(batch)
                embeddings.extend(batch_embeddings)
        except Exception as exc:
            logger.warning("Embedding failed, storing chunks without vectors: %s", exc)
            embeddings = [None] * len(chunks)

    begin_document_write(db)
    try:
        current_source = (
            db.query(Document.raw_text).filter(Document.id == document_id).one_or_none()
        )
        if current_source is None:
            raise AppError("Document not found", 404, "not_found")
        if (current_source[0] or "") != source_text:
            db.rollback()
            return 0

        db.query(DocChunk).filter(DocChunk.document_id == document_id).delete(
            synchronize_session=False
        )
        for i, chunk in enumerate(chunks):
            emb = embeddings[i] if i < len(embeddings) else None
            db.add(
                DocChunk(
                    document_id=document_id,
                    chunk_index=i,
                    text=chunk,
                    embedding=json.dumps(emb) if emb else None,
                )
            )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return len(chunks)


def begin_document_write(db: Session) -> None:
    """Start the shared short writer-order transaction for document mutations."""
    if db.in_transaction():
        db.rollback()
    db.execute(text("BEGIN IMMEDIATE"))


def _valid_vector(value: object) -> list[float] | None:
    if not isinstance(value, list) or not value:
        return None
    vector: list[float] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            return None
        try:
            number = float(item)
        except OverflowError:
            return None
        if not math.isfinite(number):
            return None
        vector.append(number)
    if not any(vector):
        return None
    return vector


def _cosine(a: list[float], b: list[float]) -> float | None:
    if len(a) != len(b):
        return None
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0 or nb == 0:
        return None
    score = dot / (na * nb)
    return score if math.isfinite(score) else None


async def search(
    db: Session, query: str, kinds: list[str] | None = None, top_k: int = 5
) -> list[dict]:
    q = db.query(DocChunk).join(Document)
    if kinds:
        q = q.filter(Document.kind.in_(kinds))
    rows = q.all()
    if not rows:
        return []

    try:
        raw_query_embeddings = await provider_adapter.embed([query])
        query_emb = _valid_vector(raw_query_embeddings[0] if raw_query_embeddings else None)
    except Exception as exc:
        logger.warning("Query embedding failed, falling back to keyword match: %s", exc)
        return _keyword_search(rows, query, top_k)
    if query_emb is None:
        return _keyword_search(rows, query, top_k)

    scored: list[tuple[float, DocChunk]] = []
    for row in rows:
        if not row.embedding:
            continue
        try:
            emb = _valid_vector(json.loads(row.embedding))
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
        if emb is None:
            continue
        score = _cosine(query_emb, emb)
        if score is not None:
            scored.append((score, row))

    if not scored:
        return _keyword_search(rows, query, top_k)

    scored.sort(key=lambda x: x[0], reverse=True)
    return [
        {"text": row.text, "score": round(score, 4), "document_id": row.document_id}
        for score, row in scored[:top_k]
    ]


def _keyword_search(rows: list[DocChunk], query: str, top_k: int) -> list[dict]:
    terms = [t for t in query.lower().split() if len(t) > 2]
    scored = []
    for row in rows:
        text_low = row.text.lower()
        score = sum(text_low.count(t) for t in terms)
        if score > 0:
            scored.append((score, row))
    scored.sort(key=lambda x: x[0], reverse=True)
    return [
        {"text": row.text, "score": float(score), "document_id": row.document_id}
        for score, row in scored[:top_k]
    ]


def get_context_text(db: Session, kind: str) -> str:
    """Полный текст последнего документа заданного типа (resume/vacancy)."""
    doc = (
        db.query(Document)
        .filter(Document.kind == kind)
        .order_by(Document.created_at.desc())
        .first()
    )
    return doc.raw_text if doc else ""
