"""Shared test fixtures: an isolated in-memory SQLite DB + HTTP client.

All HTTP tests share one in-memory engine via a `get_db` dependency override so
the real dev database is never touched. Tables are recreated before every test.
"""

import base64
import json
import time

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core import local_auth
from app.db import models
from app.db.session import get_db
from app.main import app

_engine = create_engine(
    "sqlite://",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(bind=_engine, autoflush=False, autocommit=False)


def _override_get_db():
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture(autouse=True)
def _local_api_auth(monkeypatch):
    monkeypatch.setattr(local_auth, "API_TOKEN", "test-local-token")


@pytest.fixture(autouse=True)
def _fresh_db():
    """Reset the override + schema before each test (import-order independent)."""
    app.dependency_overrides[get_db] = _override_get_db
    models.Base.metadata.drop_all(bind=_engine)
    models.Base.metadata.create_all(bind=_engine)
    yield
    app.dependency_overrides.pop(get_db, None)


@pytest.fixture
def client() -> TestClient:
    return TestClient(app, headers={"X-SkillCue-Token": local_auth.API_TOKEN})


@pytest.fixture
def db_session():
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture
def signed_account(monkeypatch, _fresh_db, db_session):
    """Opt-in account entitlement for HTTP acceptance tests, never a production key.

    Keep unlicensed/auth-negative tests unchanged. Exercise real signature and
    entitlement validation against the isolated test database.
    """
    from app.services import license

    private_key = Ed25519PrivateKey.generate()
    public_key = private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    monkeypatch.setattr(license, "PUBLIC_KEY_HEX", public_key.hex())
    now = int(time.time())
    payload = json.dumps(
        {
            "email": "acceptance@example.test",
            "plan": "max",
            "issued_at": now,
            "expires_at": now + 3600,
            "account_id": "isolated-acceptance-account",
            "source": "account",
        }
    ).encode()

    def encode(value: bytes) -> str:
        return base64.urlsafe_b64encode(value).decode().rstrip("=")

    key = f"SKILLCUE-{encode(payload)}.{encode(private_key.sign(payload))}"
    db_session.add(models.AppMeta(key="managed_license_key", value=key))
    db_session.commit()
