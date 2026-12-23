from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi import APIRouter, Depends
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.db.models import (
    Answer,
    AnswerFeedback,
    AnswerLatency,
    ApiUsage,
    AppMeta,
    DocChunk,
    Document,
    InterviewSession,
    MockSession,
    SessionAssessment,
    SessionDiagnostic,
    Transcript,
    User,
)
from app.db.session import get_db
from app.services import candidate_profile, rag_service
from app.services.session_mutation_lock import session_mutation_locks

router = APIRouter(tags=["usage"])


def _usage_rows(db: Session, since: datetime | None = None) -> list[dict]:
    query = db.query(
        ApiUsage.provider,
        ApiUsage.kind,
        func.count(ApiUsage.id),
        func.sum(ApiUsage.tokens_in),
        func.sum(ApiUsage.tokens_out),
        func.sum(ApiUsage.stt_seconds),
    )
    if since is not None:
        query = query.filter(ApiUsage.ts >= since)
    return [
        {
            "provider": r[0],
            "kind": r[1],
            "requests": r[2],
            "tokens_in": int(r[3] or 0),
            "tokens_out": int(r[4] or 0),
            "stt_seconds": int(r[5] or 0),
        }
        for r in query.group_by(ApiUsage.provider, ApiUsage.kind).all()
    ]


@router.get("/usage")
def usage(db: Session = Depends(get_db)) -> dict:
    # БД хранит наивные UTC-датывремена — сравниваем с таким же наивным UTC.
    since = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=30)
    return {
        "usage": _usage_rows(db),
        "last_30_days": _usage_rows(db, since=since),
    }


@router.delete("/data")
def delete_all_data(db: Session = Depends(get_db)) -> dict:
    """Delete local personal content without erasing identity or usage accounting."""
    session_ids = [row[0] for row in db.query(InterviewSession.id).all()]
    with session_mutation_locks(session_ids):
        try:
            rag_service.begin_document_write(db)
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
            ):
                db.query(model).delete(synchronize_session=False)
            db.query(User).update({User.display_name: None}, synchronize_session=False)
            db.query(AppMeta).filter(AppMeta.key == candidate_profile.META_KEY).delete(
                synchronize_session=False
            )
            revision = db.get(AppMeta, candidate_profile.CONTENT_DELETION_REVISION_KEY)
            if revision is None:
                db.add(
                    AppMeta(
                        key=candidate_profile.CONTENT_DELETION_REVISION_KEY,
                        value=uuid4().hex,
                    )
                )
            else:
                revision.value = uuid4().hex
            db.commit()
        except Exception:
            db.rollback()
            raise
    return {"deleted": True}
