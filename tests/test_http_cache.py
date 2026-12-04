"""HTTP caching: ETag / 304 for JSON, cache policies per path, cached rulebook pages."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pymupdf
import pytest
from fastapi.testclient import TestClient

import app as app_module
from http_cache import etag_matches


def test_etag_matching_tolerates_weak_and_encoding_suffixes() -> None:
    assert etag_matches('"abc"', '"abc"')
    assert etag_matches('W/"abc"', '"abc"')
    assert etag_matches('"abc-gzip"', '"abc"')  # Caddy's `encode` tags compressed variants
    assert etag_matches('"x", "abc-zstd"', '"abc"')
    assert etag_matches("*", '"abc"')
    assert not etag_matches('"abd"', '"abc"')
    assert not etag_matches(None, '"abc"')


def test_json_api_answers_304_until_the_data_changes(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    client.post("/api/games", headers=headers, json={"name": "Azul", "price": 500000, "stock": 1})

    first = client.get("/api/games")
    assert first.status_code == 200
    etag = first.headers["etag"]
    assert first.headers["cache-control"] == "no-cache"
    assert "X-Member-Token" in first.headers["vary"]

    again = client.get("/api/games", headers={"If-None-Match": etag})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["etag"] == etag

    client.post("/api/games", headers=headers, json={"name": "Root", "price": 900000, "stock": 1})
    changed = client.get("/api/games", headers={"If-None-Match": etag})
    assert changed.status_code == 200 and changed.headers["etag"] != etag


def test_personal_and_login_responses_are_not_shared(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    admin = client.get("/api/games", headers=headers)
    assert admin.headers["cache-control"] == "private, no-cache"
    member = client.get("/api/games", headers={"X-Member-Token": "whatever"})
    assert member.headers["cache-control"] == "private, no-cache"

    chal = client.get("/api/member/challenge")
    assert chal.headers["cache-control"] == "no-store" and "etag" not in chal.headers
    assert client.get("/api/admin/challenge").headers["cache-control"] == "no-store"
    # Errors are never given cache headers
    assert "etag" not in client.get("/api/member/me").headers


def test_static_assets_policy(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    assets = sorted((app_module.FRONTEND_DIST_DIR / "assets").glob("*.js"))
    if not assets:
        pytest.skip("frontend not built")
    res = client.get(f"/assets/{assets[0].name}")
    assert res.headers["cache-control"] == "public, max-age=31536000, immutable"
    assert client.get(f"/assets/{assets[0].name}", headers={"If-None-Match": res.headers["etag"]}).status_code == 304
    assert client.get("/").headers["cache-control"] == "no-cache"  # the page itself always revalidates


def _add_rule(db_path: Path, outputs_dir: Path, slug: str, status: str) -> None:
    pdf = outputs_dir / f"{slug}_vi.pdf"
    doc = pymupdf.open()
    for i in range(2):
        doc.new_page().insert_text((72, 72), f"Trang {i + 1}")
    doc.save(str(pdf))
    with sqlite3.connect(db_path) as c:
        c.execute(
            "INSERT INTO translated_rules (game_name, normalized_name, status, file_hash, original_filename, "
            "input_path, output_path, page_count, created_at, slug) VALUES (?, ?, ?, ?, 'x.pdf', '', ?, 2, 'x', ?)",
            (slug, slug, status, f"{slug:0<64}", str(pdf), slug),
        )


def test_rulebook_pages_are_rendered_once_and_cached(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    _add_rule(isolated_env["db_path"], isolated_env["outputs_dir"], "catan", "approved")
    _add_rule(isolated_env["db_path"], isolated_env["outputs_dir"], "secret", "pending")

    page = client.get("/api/rules/catan/page/1?w=700")
    assert page.status_code == 200 and page.headers["content-type"] == "image/jpeg"
    assert page.headers["cache-control"] == "public, max-age=86400"
    import routers.rules as rules_module

    cached = list((rules_module.CACHE_DIR / "pages").glob("*_p1_w900.jpg"))  # 700 -> next width bucket
    assert len(cached) == 1
    assert client.get("/api/rules/catan/page/1?w=700", headers={"If-None-Match": page.headers["etag"]}).status_code == 304
    assert client.get("/api/rules/catan/page/9").status_code == 404

    pdf = client.get("/api/rules/catan/preview")
    assert pdf.headers["cache-control"] == "public, max-age=86400"
    assert client.get("/api/rules/catan/preview", headers={"If-None-Match": pdf.headers["etag"]}).status_code == 304

    # Unreviewed rulebooks: hidden from the public, never stored by shared caches
    assert client.get("/api/rules/secret/page/1").status_code == 404
    admin = client.get("/api/rules/secret/page/1", headers=isolated_env["headers"])
    assert admin.status_code == 200 and admin.headers["cache-control"] == "private, no-store"
