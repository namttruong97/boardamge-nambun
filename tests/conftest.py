"""Shared pytest fixtures."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import app as app_module
import database


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Use isolated SQLite DB and temp upload/output directories per test."""
    db_path = tmp_path / "test_nambun.db"
    uploads_dir = tmp_path / "uploads"
    outputs_dir = tmp_path / "outputs"
    uploads_dir.mkdir()
    outputs_dir.mkdir()

    monkeypatch.setattr(database, "DB_PATH", db_path)
    monkeypatch.setattr(app_module, "UPLOADS_DIR", uploads_dir)
    monkeypatch.setattr(app_module, "OUTPUTS_DIR", outputs_dir)
    import routers.rules as rules_module

    monkeypatch.setattr(rules_module, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(rules_module, "COVERS_DIR", tmp_path / "covers")
    monkeypatch.setenv("ADMIN_PASSCODE", "testpass2026")
    app_module.JOBS.clear()

    import routers.inventory as inv_module

    inv_module._CHALLENGES.clear()
    inv_module._FAILED_ATTEMPTS.clear()
    inv_module._LOCKED_UNTIL.clear()

    database.init_db(db_path)
    client = TestClient(app_module.app)

    # Log in through the real captcha flow to get an admin Bearer token.
    chal = client.get("/api/admin/challenge").json()
    captcha_code = inv_module._CHALLENGES[chal["nonce"]][0]
    token = client.post(
        "/api/admin/verify",
        json={"nonce": chal["nonce"], "passcode": "testpass2026", "captcha": captcha_code},
    ).json()["token"]

    return {
        "client": client,
        "headers": {"Authorization": f"Bearer {token}"},
        "db_path": db_path,
        "uploads_dir": uploads_dir,
        "outputs_dir": outputs_dir,
    }
