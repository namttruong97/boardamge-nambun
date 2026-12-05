"""Comprehensive tests for inventory, orders, settings, stats, and translated rules APIs."""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

import pymupdf
import pytest
from fastapi.testclient import TestClient

import app as app_module
import database
from translator.providers import TranslationError, TranslatorProvider


class MockRuleProvider(TranslatorProvider):
    """Deterministic offline translator for rulebook tests."""

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        return [f"[VI] {t}" for t in texts]


def _make_sample_pdf_bytes(title: str = "Catan Rulebook") -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((50, 80), title, fontsize=18, color=(0, 0, 0))
    page.insert_text((50, 120), "Setup and Turn Order", fontsize=12, color=(0.2, 0.2, 0.2))
    data = doc.tobytes()
    doc.close()
    return data


def test_admin_auth_and_settings(isolated_env) -> None:
    import routers.inventory as inv_module

    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    # Missing captcha -> 400
    assert client.post("/api/admin/verify", json={"passcode": "testpass2026"}).status_code == 400

    # Verify with challenge + captcha
    chal = client.get("/api/admin/challenge").json()
    captcha_code = inv_module._CHALLENGES[chal["nonce"]][0]
    ok_resp = client.post(
        "/api/admin/verify",
        json={"nonce": chal["nonce"], "passcode": "testpass2026", "captcha": captcha_code},
    )
    assert ok_resp.status_code == 200
    assert ok_resp.json()["ok"] is True
    assert ok_resp.json().get("token")

    # Public settings defaults
    settings_resp = client.get("/api/settings")
    assert settings_resp.status_code == 200
    settings = settings_resp.json()
    assert settings["shop_name"] == "Boardgame Nam Bún"
    assert settings["messenger_username"] == "NamBunBoardgame"

    # Protected settings update
    assert client.put("/api/settings", json={"shop_name": "X"}).status_code == 401
    upd = client.put(
        "/api/settings",
        headers=headers,
        json={"shop_name": "Nam Bún Store", "facebook_page_url": "https://fb.com/nambun"},
    )
    assert upd.status_code == 200
    assert upd.json()["shop_name"] == "Nam Bún Store"
    assert upd.json()["facebook_page_url"] == "https://fb.com/nambun"


def test_showcase_setting_is_normalized(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    # Public, empty by default -> homepage falls back to its hardcoded covers
    assert client.get("/api/settings").json().get("showcase_game_ids", "") == ""

    assert client.put("/api/settings", json={"showcase_game_ids": "1,2"}).status_code == 401

    # Junk dropped, duplicates removed, order kept, capped at 4
    resp = client.put("/api/settings", headers=headers, json={"showcase_game_ids": " 5, abc, 2,5,-1,0, 9, 3, 7"})
    assert resp.status_code == 200
    assert resp.json()["showcase_game_ids"] == "5,2,9,3"
    assert client.get("/api/settings").json()["showcase_game_ids"] == "5,2,9,3"

    # Clearing the selection
    resp = client.put("/api/settings", headers=headers, json={"showcase_game_ids": ""})
    assert resp.json()["showcase_game_ids"] == ""


def test_games_inventory_orders_and_stats(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    # Unauthorized create game
    assert client.post("/api/games", json={"name": "Catan"}).status_code == 401

    # Create new & used games
    g1 = client.post(
        "/api/games",
        headers=headers,
        json={
            "name": "Catan Tiếng Việt",
            "condition": "new",
            "category": "Strategy",
            "players": "3-4",
            "playtime": "60-90p",
            "price": 750000,
            "import_price": 500000,
            "stock": 2,
        },
    )
    assert g1.status_code == 200
    g1_data = g1.json()
    assert g1_data["slug"] == "catan-tieng-viet"

    g2 = client.post(
        "/api/games",
        headers=headers,
        json={
            "name": "Splendor (Cũ 95%)",
            "condition": "used",
            "category": "Family",
            "price": 400000,
            "import_price": 250000,
            "stock": 0,
        },
    )
    assert g2.status_code == 200
    g2_data = g2.json()

    # Search & filter games (public)
    all_games = client.get("/api/games").json()["items"]
    assert len(all_games) == 2

    in_stock = client.get("/api/games?in_stock_only=true").json()["items"]
    assert len(in_stock) == 1
    assert in_stock[0]["id"] == g1_data["id"]

    used_only = client.get("/api/games?condition=used").json()["items"]
    assert len(used_only) == 1
    assert used_only[0]["id"] == g2_data["id"]

    search_no_diacritics = client.get("/api/games?search=tieng viet").json()["items"]
    assert len(search_no_diacritics) == 1
    assert search_no_diacritics[0]["id"] == g1_data["id"]

    # Update game
    upd = client.put(
        f"/api/games/{g1_data['id']}",
        headers=headers,
        json={"price": 800000},
    )
    assert upd.status_code == 200
    assert upd.json()["price"] == 800000

    # Import stock (updates stock and import_price)
    imp = client.post(
        "/api/inventory/import",
        headers=headers,
        json={
            "game_id": g1_data["id"],
            "quantity": 3,
            "unit_cost": 450000,
            "note": "Nhập đợt 2",
        },
    )
    assert imp.status_code == 200
    assert imp.json()["current_stock"] == 5

    imports_list = client.get("/api/inventory/imports", headers=headers).json()["items"]
    # Newest first: this restock, then the opening stock recorded when the game was created
    assert [(i["game_name"], i["quantity"], i["note"]) for i in imports_list] == [
        ("Catan Tiếng Việt", 3, imports_list[0]["note"]),
        ("Catan Tiếng Việt", 2, "Nhập lần đầu"),
    ]

    # Create order exceeding stock -> 400
    bad_order = client.post(
        "/api/orders",
        headers=headers,
        json={"game_id": g1_data["id"], "buyer_name": "Khách A", "quantity": 10},
    )
    assert bad_order.status_code == 400

    # Valid order (uses default price=800000 and cost_price=450000)
    order = client.post(
        "/api/orders",
        headers=headers,
        json={
            "game_id": g1_data["id"],
            "buyer_name": "Nguyễn Văn A",
            "buyer_contact": "0901234567",
            "quantity": 2,
        },
    )
    assert order.status_code == 200
    order_data = order.json()
    assert order_data["sale_price"] == 800000
    assert order_data["cost_price"] == 450000
    assert order_data["profit"] == 700000

    orders_list = client.get("/api/orders", headers=headers).json()["items"]
    assert len(orders_list) == 1
    assert orders_list[0]["game_name"] == "Catan Tiếng Việt"
    assert orders_list[0]["game_condition"] == "new"
    assert orders_list[0]["profit"] == 700000

    # Stats check
    stats = client.get("/api/admin/stats", headers=headers).json()
    assert stats["total_games"] == 2
    assert stats["total_stock"] == 3  # 5 - 2
    assert stats["out_of_stock_count"] == 1  # g2 has stock 0
    assert stats["total_orders"] == 1
    assert stats["total_revenue"] == 1600000
    assert stats["total_cost"] == 900000
    assert stats["estimated_profit"] == 700000
    assert stats["pending_rules_count"] == 0

    # Delete game
    del_resp = client.delete(f"/api/games/{g2_data['id']}", headers=headers)
    assert del_resp.status_code == 200
    assert len(client.get("/api/games").json()["items"]) == 1


def test_translate_cache_and_rules_moderation_flow(
    isolated_env, monkeypatch: pytest.MonkeyPatch
) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    monkeypatch.setattr(
        app_module,
        "create_provider",
        lambda *_args, **_kwargs: MockRuleProvider(),
    )

    pdf_bytes = _make_sample_pdf_bytes("Terraforming Mars")

    # 1. Start translation with game_name
    resp = client.post(
        "/api/translate",
        files={"file": ("tm_rules.pdf", pdf_bytes, "application/pdf")},
        data={"provider": "google", "game_name": "Chinh Phục Sao Hỏa"},
    )
    assert resp.status_code == 200
    job_id = resp.json()["job_id"]
    assert not job_id.startswith("cached-")

    # Poll until done
    status_data = {}
    for _ in range(50):
        status_data = client.get(f"/api/jobs/{job_id}").json()
        if status_data["status"] in ("done", "error"):
            break
        time.sleep(0.05)

    assert status_data["status"] == "done"
    rule_id = status_data["rule_id"]
    assert rule_id is not None

    # 2. Re-upload identical PDF -> the admin gets the cached (still pending) translation immediately
    cached_resp = client.post(
        "/api/translate",
        headers=headers,
        files={"file": ("tm_rules_copy.pdf", pdf_bytes, "application/pdf")},
        data={"provider": "google", "game_name": "Duplicate"},
    )
    assert cached_resp.status_code == 200
    cached_json = cached_resp.json()
    assert cached_json["cached"] is True
    assert cached_json["job_id"] == f"cached-{rule_id}"
    assert cached_json["rule_id"] == rule_id
    assert cached_json["rule"]["game_name"] == "Chinh Phục Sao Hỏa"
    pending_slug = cached_json["rule"]["slug"]
    assert pending_slug == "chinh-phuc-sao-hoa"
    # Unreviewed: URLs carry the file-hash key; without it the rule stays hidden
    assert cached_json["rule"]["preview_url"].startswith(f"/api/rules/{pending_slug}/preview?key=")
    keyed = client.get(cached_json["rule"]["preview_url"])
    assert keyed.status_code == 200 and keyed.headers["cache-control"] == "private, no-store"
    assert client.get(f"/api/rules/{pending_slug}/preview?key=deadbeef").status_code == 404

    # 3. Pending rule is NOT in public search yet
    assert client.get("/api/rules/search?q=sao hoa").json()["items"] == []
    # ...and cannot be opened by guessing its id (404, same as a missing rule) — only the admin can
    for sub in ("preview", "download", "cover", "page/1"):
        assert client.get(f"/api/rules/{pending_slug}/{sub}").status_code == 404
        assert client.get(f"/api/rules/{rule_id}/{sub}").status_code == 404  # numeric ids are not URLs
    admin_prev = client.get(f"/api/rules/{pending_slug}/preview", headers=headers)
    assert admin_prev.status_code == 200 and admin_prev.content.startswith(b"%PDF")

    # Pending rule IS in admin list & stats
    pending_list = client.get("/api/admin/rules?status=pending", headers=headers).json()["items"]
    assert len(pending_list) == 1
    assert pending_list[0]["id"] == rule_id
    stats = client.get("/api/admin/stats", headers=headers).json()
    assert stats["pending_rules_count"] == 1

    # 4. Approve and rename rule
    patch_resp = client.patch(
        f"/api/admin/rules/{rule_id}",
        headers=headers,
        json={"game_name": "Chinh Phục Sao Hỏa (Terraforming Mars)", "status": "approved"},
    )
    assert patch_resp.status_code == 200
    assert patch_resp.json()["status"] == "approved"
    assert patch_resp.json()["reviewed_at"] is not None
    input_file = Path(isolated_env["uploads_dir"]) / f"{job_id}.pdf"
    assert not input_file.exists()

    # 5. Public search with Vietnamese diacritic-insensitive & fuzzy match
    search_exact = client.get("/api/rules/search?q=chinh phuc sao hoa").json()["items"]
    assert len(search_exact) == 1
    assert client.get("/api/rules/search?q=yinzi%20ming").json()["items"] == []
    assert search_exact[0]["id"] == rule_id

    search_fuzzy = client.get("/api/rules/search?q=terrafrming").json()["items"]
    assert len(search_fuzzy) == 1
    # Renamed while still pending -> the public slug follows the final name
    slug = search_fuzzy[0]["slug"]
    assert slug == "chinh-phuc-sao-hoa-terraforming-mars"
    assert search_fuzzy[0]["preview_url"] == f"/api/rules/{slug}/preview"
    assert search_fuzzy[0]["download_url"] == f"/api/rules/{slug}/download"
    assert client.get(f"/api/rules/{pending_slug}/preview").status_code == 404

    # Anyone re-uploading the same PDF now gets the approved translation for free
    again = client.post(
        "/api/translate",
        files={"file": ("again.pdf", pdf_bytes, "application/pdf")},
        data={"provider": "google"},
    ).json()
    assert again["cached"] is True and again["rule"]["slug"] == slug

    # A later rename of an approved rule keeps its URL (shared links keep working)
    client.patch(f"/api/admin/rules/{rule_id}", headers=headers, json={"game_name": "Terraforming Mars VN"})
    assert client.get("/api/rules/search?q=terraforming").json()["items"][0]["slug"] == slug

    # 6. Preview & download endpoints return PDF
    prev = client.get(f"/api/rules/{slug}/preview")
    assert prev.status_code == 200
    assert prev.headers["content-type"] == "application/pdf"
    assert prev.content.startswith(b"%PDF")

    dl = client.get(f"/api/rules/{slug}/download")
    assert dl.status_code == 200
    assert dl.headers["content-type"] == "application/pdf"
    assert "tm_rules_vi.pdf" in dl.headers.get("content-disposition", "")

    # 7. Delete rule removes DB record and files
    output_file = Path(isolated_env["outputs_dir"]) / f"{job_id}_vi.pdf"
    assert output_file.exists()
    del_resp = client.delete(f"/api/admin/rules/{rule_id}", headers=headers)
    assert del_resp.status_code == 200
    assert not output_file.exists()
    assert client.get("/api/rules/search?q=").json()["items"] == []


def test_spa_routes_fallback_and_dist(
    isolated_env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client: TestClient = isolated_env["client"]

    # Without frontend/dist -> fallback to static/index.html
    nonexistent_dist = tmp_path / "no_dist"
    monkeypatch.setattr(app_module, "FRONTEND_DIST_DIR", nonexistent_dist)
    for route in ("/", "/admin", "/rules"):
        resp = client.get(route)
        assert resp.status_code == 200
        assert "Dịch PDF Tiếng Anh" in resp.text

    # With frontend/dist/index.html -> serves React build
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    (dist_dir / "index.html").write_text("<html><body>Nam Bun SPA</body></html>", encoding="utf-8")
    monkeypatch.setattr(app_module, "FRONTEND_DIST_DIR", dist_dir)
    for route in ("/", "/admin", "/rules"):
        resp = client.get(route)
        assert resp.status_code == 200
        assert "Nam Bun SPA" in resp.text


def test_admin_challenge_and_bearer_session(isolated_env) -> None:
    import hashlib
    import routers.inventory as inv_module

    client: TestClient = isolated_env["client"]

    # 1. Request one-time challenge nonce + SVG captcha
    chal = client.get("/api/admin/challenge")
    assert chal.status_code == 200
    chal_data = chal.json()
    nonce = chal_data["nonce"]
    assert chal_data["captcha_image"].startswith("data:image/svg+xml;base64,")

    # 2. Wrong captcha is rejected (401)
    bad_captcha = client.post(
        "/api/admin/verify",
        json={"nonce": nonce, "proof": "0" * 64, "captcha": "WRONG"},
    )
    assert bad_captcha.status_code == 401

    # 3. Valid captcha + valid SHA-256(nonce:passcode) succeeds
    chal2 = client.get("/api/admin/challenge").json()
    nonce2 = chal2["nonce"]
    captcha2 = inv_module._CHALLENGES[nonce2][0]
    proof = hashlib.sha256(f"{nonce2}:testpass2026".encode("utf-8")).hexdigest()
    ok_verify = client.post(
        "/api/admin/verify",
        json={"nonce": nonce2, "proof": proof, "captcha": captcha2.lower()},
    )
    assert ok_verify.status_code == 200
    body = ok_verify.json()
    assert body["ok"] is True
    token = body["token"]
    assert token and token != "testpass2026"

    # 4. Bearer token works on /api/admin/session and /api/admin/stats
    bearer = {"Authorization": f"Bearer {token}"}
    assert client.get("/api/admin/session", headers=bearer).status_code == 200
    assert client.get("/api/admin/stats", headers=bearer).status_code == 200

    # 5. Logout revokes token
    assert client.post("/api/admin/logout", headers=bearer).status_code == 200
    assert client.get("/api/admin/session", headers=bearer).status_code == 401

    # 6. Brute-force protection: 5 failed attempts lock out IP with 429
    for _ in range(5):
        c = client.get("/api/admin/challenge").json()
        resp = client.post(
            "/api/admin/verify",
            json={"nonce": c["nonce"], "proof": "0" * 64, "captcha": "BAD00"},
        )
        assert resp.status_code == 401

    c_locked = client.get("/api/admin/challenge").json()
    locked_resp = client.post(
        "/api/admin/verify",
        json={"nonce": c_locked["nonce"], "proof": "0" * 64, "captcha": "BAD00"},
    )
    assert locked_resp.status_code == 429


def test_bgg_search_and_thing_autofill(isolated_env, monkeypatch: pytest.MonkeyPatch) -> None:
    import routers.bgg as bgg_module

    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    # Without token -> 400
    monkeypatch.delenv("BGG_API_TOKEN", raising=False)
    assert client.get("/api/admin/bgg/search?q=Catan", headers=headers).status_code == 400

    # Save token via settings -> masked in public GET /api/settings
    save_resp = client.put("/api/settings", headers=headers, json={"bgg_api_token": "bgg-secret-123"})
    assert save_resp.status_code == 200
    settings_pub = client.get("/api/settings").json()
    assert "bgg_api_token" not in settings_pub
    assert settings_pub["bgg_api_token_configured"] == "true"

    sample_search_xml = """<?xml version="1.0" encoding="utf-8"?>
    <items total="2">
      <item type="boardgame" id="13">
        <name type="primary" value="CATAN"/>
        <yearpublished value="1995"/>
      </item>
      <item type="boardgame" id="27710">
        <name type="primary" value="Catan: Cities &amp; Knights"/>
        <yearpublished value="1998"/>
      </item>
    </items>"""

    sample_thing_xml = """<?xml version="1.0" encoding="utf-8"?>
    <items>
      <item type="boardgame" id="13">
        <image>https://cf.geekdo-images.com/catan.jpg</image>
        <name type="primary" value="CATAN"/>
        <description>Trade, build &amp; settle!&lt;br/&gt;Classic game.</description>
        <yearpublished value="1995"/>
        <minplayers value="3"/>
        <maxplayers value="4"/>
        <minplaytime value="60"/>
        <maxplaytime value="120"/>
        <playingtime value="120"/>
        <link type="boardgamecategory" id="1021" value="Economic"/>
        <link type="boardgamecategory" id="1026" value="Negotiation"/>
        <statistics>
          <ratings>
            <average value="7.1045"/>
            <averageweight value="2.295"/>
          </ratings>
        </statistics>
      </item>
    </items>"""

    def fake_fetch(url: str, params: dict[str, str], token: str) -> str:
        assert token == "bgg-secret-123"
        if url.endswith("/search"):
            return sample_search_xml
        return sample_thing_xml

    monkeypatch.setattr(bgg_module, "_fetch_bgg_xml", fake_fetch)
    monkeypatch.setattr(bgg_module, "_translate_description_to_vi", lambda text: text)

    search_resp = client.get("/api/admin/bgg/search?q=Catan", headers=headers)
    assert search_resp.status_code == 200
    items = search_resp.json()["items"]
    assert len(items) == 2
    assert items[0]["id"] == 13
    assert items[0]["name"] == "CATAN"

    detail_resp = client.get("/api/admin/bgg/thing/13", headers=headers)
    assert detail_resp.status_code == 200
    detail = detail_resp.json()
    assert detail["name"] == "CATAN"
    assert detail["players"] == "3–4 người"
    assert detail["playtime"] == "60–120 phút"
    assert detail["category"] == "Economic, Negotiation"
    assert detail["bgg_url"] == "https://boardgamegeek.com/boardgame/13"
    assert detail["bgg_rating"] == 7.1
    assert detail["bgg_weight"] == 2.29
    assert detail["image_url"] == "https://cf.geekdo-images.com/catan.jpg"
    assert "Trade, build & settle!" in detail["description"]


def test_import_translated_rule_pdfs(isolated_env, tmp_path: Path) -> None:
    """scripts/import_rules.py stores manual translations as approved rules with a translator."""
    import importlib.util

    import pymupdf

    spec = importlib.util.spec_from_file_location("import_rules", Path(__file__).resolve().parent.parent / "scripts" / "import_rules.py")
    import_rules = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(import_rules)

    src = tmp_path / "drive"
    (src / "OINK GAMES").mkdir(parents=True)
    for rel, pages in [("Magical Athlete - Viet Hoa.pdf", 3), ("OINK GAMES/VH-Durian.pdf", 2)]:
        doc = pymupdf.open()
        for i in range(pages):
            doc.new_page().insert_text((72, 72), f"{rel} trang {i + 1}")
        doc.save(src / rel)
    (src / "notes.pdf").write_text("not really a pdf")

    out = tmp_path / "outputs"
    stats = import_rules.import_pdfs([str(src)], "Duy Phùng", out)
    assert stats == {"imported": 2, "skipped": 0, "failed": 1}
    # re-running is idempotent
    assert import_rules.import_pdfs([str(src)], "Duy Phùng", out)["skipped"] == 2

    client: TestClient = isolated_env["client"]
    items = client.get("/api/rules/search").json()["items"]
    by_name = {r["game_name"]: r for r in items}
    assert set(by_name) == {"Magical Athlete", "Durian"}
    assert by_name["Magical Athlete"]["translator"] == "Duy Phùng"
    assert by_name["Magical Athlete"]["page_count"] == 3
    assert by_name["Durian"]["provider"] == "manual"
    resp = client.get(by_name["Durian"]["download_url"])
    assert resp.status_code == 200 and resp.content.startswith(b"%PDF-")


def test_translate_always_uses_admin_provider(isolated_env, monkeypatch: pytest.MonkeyPatch) -> None:
    """Customers can't pick the engine or key: client-sent provider/api_key/model are ignored."""
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    client.put(
        "/api/settings",
        headers=headers,
        json={"translation_provider": "claude", "translation_api_key": "admin-key", "translation_model": "admin-model"},
    )
    used: dict = {}

    def fake_create_provider(name, api_key=None, model=None, game_name=""):  # noqa: ANN001
        used.update(name=name, api_key=api_key, model=model)
        return MockRuleProvider()

    monkeypatch.setattr(app_module, "create_provider", fake_create_provider)
    resp = client.post(
        "/api/translate",
        files={"file": ("x.pdf", _make_sample_pdf_bytes("Admin Choice"), "application/pdf")},
        data={"provider": "openai", "api_key": "customer-key", "model": "customer-model", "game_name": "X"},
    )
    assert resp.status_code == 200
    job_id = resp.json()["job_id"]
    for _ in range(50):
        if client.get(f"/api/jobs/{job_id}").json().get("status") in ("done", "error"):
            break
        time.sleep(0.1)
    assert used == {"name": "claude", "api_key": "admin-key", "model": "admin-model"}


def _wait_job(client: TestClient, job_id: str) -> dict:
    data: dict = {}
    for _ in range(100):
        data = client.get(f"/api/jobs/{job_id}").json()
        if data.get("status") in ("done", "error"):
            break
        time.sleep(0.05)
    return data


def test_daily_upload_limit_per_ip(isolated_env, monkeypatch: pytest.MonkeyPatch) -> None:
    """Customers get 1 new translation per IP per day; cache hits are free, admins are exempt."""
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    monkeypatch.setattr(app_module, "create_provider", lambda *_a, **_k: MockRuleProvider())

    first_pdf = _make_sample_pdf_bytes("Quota One")
    first = client.post("/api/translate", files={"file": ("a.pdf", first_pdf, "application/pdf")})
    assert first.status_code == 200
    assert _wait_job(client, first.json()["job_id"])["status"] == "done"

    # Same file again -> served from cache, does not need quota
    again = client.post("/api/translate", files={"file": ("a2.pdf", first_pdf, "application/pdf")})
    assert again.status_code == 200 and again.json()["cached"] is True

    # A new file the same day -> blocked
    second_pdf = _make_sample_pdf_bytes("Quota Two")
    blocked = client.post("/api/translate", files={"file": ("b.pdf", second_pdf, "application/pdf")})
    assert blocked.status_code == 429

    # Spoofed proxy headers from an untrusted peer don't reset the quota
    monkeypatch.setenv("TRUSTED_PROXIES", "10.9.9.9")
    spoofed = client.post(
        "/api/translate",
        files={"file": ("b.pdf", second_pdf, "application/pdf")},
        headers={"X-Forwarded-For": "1.2.3.4", "X-Real-IP": "1.2.3.4"},
    )
    assert spoofed.status_code == 429

    # Admin session is exempt
    admin = client.post("/api/translate", files={"file": ("b.pdf", second_pdf, "application/pdf")}, headers=headers)
    assert admin.status_code == 200


def test_failed_translation_refunds_quota(isolated_env, monkeypatch: pytest.MonkeyPatch) -> None:
    client: TestClient = isolated_env["client"]

    class BrokenProvider(MockRuleProvider):
        def _translate_uncached(self, texts, source_lang, target_lang):  # noqa: ANN001
            raise TranslationError("boom")

    monkeypatch.setattr(app_module, "create_provider", lambda *_a, **_k: BrokenProvider())
    failed = client.post("/api/translate", files={"file": ("f.pdf", _make_sample_pdf_bytes("Fail"), "application/pdf")})
    assert failed.status_code == 200
    assert _wait_job(client, failed.json()["job_id"])["status"] == "error"

    monkeypatch.setattr(app_module, "create_provider", lambda *_a, **_k: MockRuleProvider())
    retry = client.post("/api/translate", files={"file": ("g.pdf", _make_sample_pdf_bytes("Retry"), "application/pdf")})
    assert retry.status_code == 200


def test_passcode_header_no_longer_grants_admin(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    resp = client.get("/api/admin/stats", headers={"X-Admin-Passcode": "testpass2026"})
    assert resp.status_code == 401


def test_multi_game_order_is_one_order_and_all_or_nothing(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    def make(name: str, stock: int, price: int) -> int:
        res = client.post(
            "/api/games",
            headers=headers,
            json={"name": name, "price": price, "import_price": price // 2, "stock": stock},
        )
        return res.json()["id"]

    a, b = make("Azul", 3, 600000), make("Root", 1, 1200000)

    # Root has only 1 left -> whole order rejected, Azul stock untouched
    bad = client.post(
        "/api/orders",
        headers=headers,
        json={
            "buyer_name": "Chị B",
            "items": [{"game_id": a, "quantity": 1}, {"game_id": b, "quantity": 2}],
        },
    )
    assert bad.status_code == 400
    assert "Root" in bad.json()["detail"]
    stocks = {g["id"]: g["stock"] for g in client.get("/api/games").json()["items"]}
    assert stocks == {a: 3, b: 1}

    ok = client.post(
        "/api/orders",
        headers=headers,
        json={
            "buyer_name": "Chị B",
            "buyer_contact": "fb.com/chib",
            "note": "Ship COD",
            "items": [
                {"game_id": a, "quantity": 2, "sale_price": 550000},
                {"game_id": b, "quantity": 1},
            ],
        },
    )
    assert ok.status_code == 200
    data = ok.json()
    assert data["order_code"].startswith("DH")
    assert len(data["items"]) == 2
    assert data["total_revenue"] == 2 * 550000 + 1200000
    assert data["total_profit"] == 2 * (550000 - 300000) + (1200000 - 600000)

    lines = client.get("/api/orders", headers=headers).json()["items"]
    assert {line["order_code"] for line in lines} == {data["order_code"]}
    assert all(line["buyer_name"] == "Chị B" and line["note"] == "Ship COD" for line in lines)

    stocks = {g["id"]: g["stock"] for g in client.get("/api/games").json()["items"]}
    assert stocks == {a: 1, b: 0}

    stats = client.get("/api/admin/stats", headers=headers).json()
    assert stats["total_orders"] == 1

    assert client.post("/api/orders", headers=headers, json={"buyer_name": "X"}).status_code == 422


def test_orders_create_and_reuse_customers_by_phone(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    gid = client.post(
        "/api/games", headers=headers, json={"name": "Azul", "price": 500000, "import_price": 300000, "stock": 5}
    ).json()["id"]

    def buy(customer: dict, qty: int = 1):
        return client.post(
            "/api/orders",
            headers=headers,
            json={"customer": customer, "items": [{"game_id": gid, "quantity": qty}]},
        )

    assert buy({"name": "Lan", "phone": "12"}).status_code == 422  # too short

    first = buy({"name": "Lan", "phone": "+84 901 234 567", "address": "Q1"})
    assert first.status_code == 200
    # Same phone typed differently -> same customer; empty optional fields don't wipe old ones
    second = buy({"name": "Lan Nguyễn", "phone": "0901.234.567", "facebook_url": "fb.com/lan"}, qty=2)
    assert second.status_code == 200
    buy({"name": "Minh", "phone": "0988000111"})

    customers = client.get("/api/customers", headers=headers).json()["items"]
    assert len(customers) == 2
    lan = next(c for c in customers if c["phone"] == "0901234567")
    assert lan["name"] == "Lan Nguyễn"
    assert lan["display_name"] == "Lan Nguyễn 567"
    assert lan["address"] == "Q1" and lan["facebook_url"] == "fb.com/lan"
    assert lan["order_count"] == 2 and lan["games_bought"] == 3
    assert lan["total_spent"] == 1500000

    lines = client.get("/api/orders", headers=headers).json()["items"]
    assert {line["customer_phone"] for line in lines} == {"0901234567", "0988000111"}
    assert all(line["customer_id"] for line in lines)

    assert client.get("/api/customers").status_code == 401


def test_customer_admin_membership_edit_and_delete(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    created = client.post(
        "/api/customers",
        headers=headers,
        json={"name": " Hoa  Trần ", "phone": "0912 345 678", "is_member": True, "note": "VIP"},
    )
    assert created.status_code == 200
    hoa = created.json()
    assert hoa["name"] == "Hoa Trần" and hoa["display_name"] == "Hoa Trần 678"
    assert hoa["is_member"] is True and hoa["member_since"]
    assert hoa["order_count"] == 0 and hoa["total_spent"] == 0

    dup = client.post("/api/customers", headers=headers, json={"name": "X", "phone": "+84912345678"})
    assert dup.status_code == 409

    gid = client.post(
        "/api/games", headers=headers, json={"name": "Azul", "price": 500000, "stock": 3}
    ).json()["id"]
    client.post(
        "/api/orders",
        headers=headers,
        json={"customer": {"name": "Hoa Trần", "phone": "0912345678"}, "items": [{"game_id": gid}]},
    )

    # Leaving membership clears member_since; renaming updates the order snapshot too
    upd = client.put(
        f"/api/customers/{hoa['id']}", headers=headers, json={"is_member": False, "name": "Hoa T"}
    )
    assert upd.status_code == 200
    assert upd.json()["is_member"] is False and upd.json()["member_since"] is None
    assert upd.json()["order_count"] == 1 and upd.json()["total_spent"] == 500000
    assert client.get("/api/orders", headers=headers).json()["items"][0]["buyer_name"] == "Hoa T"

    other = client.post("/api/customers", headers=headers, json={"name": "Nam", "phone": "0987654321"}).json()
    assert client.put(
        f"/api/customers/{other['id']}", headers=headers, json={"phone": "0912345678"}
    ).status_code == 409

    # Customers with orders cannot be deleted; others can
    assert client.delete(f"/api/customers/{hoa['id']}", headers=headers).status_code == 400
    assert client.delete(f"/api/customers/{other['id']}", headers=headers).status_code == 200
    assert client.put("/api/customers/9999", headers=headers, json={"name": "x"}).status_code == 404


def test_member_prices_are_per_game_and_private(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    a = client.post(
        "/api/games",
        headers=headers,
        json={"name": "Azul", "price": 600000, "import_price": 400000, "stock": 2, "member_price": 540000},
    ).json()
    b = client.post("/api/games", headers=headers, json={"name": "Root", "price": 1200000, "stock": 1}).json()
    assert a["member_price"] == 540000 and b["member_price"] is None

    # Public visitors never see cost or member prices
    public = client.get("/api/games").json()["items"]
    assert all("import_price" not in g and "member_price" not in g for g in public)
    admin = {g["id"]: g for g in client.get("/api/games", headers=headers).json()["items"]}
    assert admin[a["id"]]["import_price"] == 400000

    res = client.put(
        "/api/games/member-prices",
        headers=headers,
        json={"items": [{"game_id": a["id"], "member_price": None}, {"game_id": b["id"], "member_price": 1000000}]},
    )
    assert res.status_code == 200 and res.json()["updated"] == 2
    admin = {g["id"]: g for g in client.get("/api/games", headers=headers).json()["items"]}
    assert admin[a["id"]]["member_price"] is None
    assert admin[b["id"]]["member_price"] == 1000000

    # Unknown game -> nothing is changed
    bad = client.put(
        "/api/games/member-prices",
        headers=headers,
        json={"items": [{"game_id": b["id"], "member_price": 1}, {"game_id": 9999, "member_price": 1}]},
    )
    assert bad.status_code == 404
    assert {g["id"]: g for g in client.get("/api/games", headers=headers).json()["items"]}[b["id"]][
        "member_price"
    ] == 1000000

    # Single-game edit can clear it too
    client.put(f"/api/games/{b['id']}", headers=headers, json={"member_price": None})
    admin = {g["id"]: g for g in client.get("/api/games", headers=headers).json()["items"]}
    assert admin[b["id"]]["member_price"] is None
    assert client.put("/api/games/member-prices", json={"items": []}).status_code == 401


def test_cancelling_an_order_restores_stock(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    def make(name: str, stock: int) -> int:
        return client.post(
            "/api/games", headers=headers, json={"name": name, "price": 500000, "import_price": 300000, "stock": stock}
        ).json()["id"]

    a, b = make("Ito", 3), make("Hints & Tints", 1)
    customer = {"name": "Lộc", "phone": "0938998362"}
    order = client.post(
        "/api/orders",
        headers=headers,
        json={"customer": customer, "items": [{"game_id": a, "quantity": 2}, {"game_id": b, "quantity": 1}]},
    ).json()
    other = client.post(
        "/api/orders", headers=headers, json={"customer": customer, "items": [{"game_id": a, "quantity": 1}]}
    ).json()
    stocks = lambda: {g["id"]: g["stock"] for g in client.get("/api/games").json()["items"]}  # noqa: E731
    assert stocks() == {a: 0, b: 0}

    res = client.delete(f"/api/orders/{order['order_code']}", headers=headers)
    assert res.status_code == 200
    assert res.json()["deleted_lines"] == 2
    assert {r["name"]: (r["quantity"], r["stock"]) for r in res.json()["restored"]} == {
        "Ito": (2, 2),
        "Hints & Tints": (1, 1),
    }
    assert stocks() == {a: 2, b: 1}  # the other order is untouched
    codes = {line["order_code"] for line in client.get("/api/orders", headers=headers).json()["items"]}
    assert codes == {other["order_code"]}
    assert client.get("/api/admin/stats", headers=headers).json()["total_orders"] == 1
    # Customer stays; their stats follow the remaining order
    lc = next(c for c in client.get("/api/customers", headers=headers).json()["items"] if c["phone"] == "0938998362")
    assert lc["order_count"] == 1 and lc["games_bought"] == 1

    # Twice -> 404; anonymous -> 401
    assert client.delete(f"/api/orders/{order['order_code']}", headers=headers).status_code == 404
    assert client.delete(f"/api/orders/{other['order_code']}").status_code == 401

    # Old single-game orders (no order code) are cancelled by their line id
    legacy = client.post(
        "/api/orders", headers=headers, json={"buyer_name": "Cũ", "game_id": b, "quantity": 1}
    ).json()
    with sqlite3.connect(isolated_env["db_path"]) as c:
        c.execute("UPDATE orders SET order_code = '' WHERE id = ?", (legacy["id"],))
    assert stocks()[b] == 0
    assert client.delete(f"/api/orders/{legacy['id']}", headers=headers).status_code == 200
    assert stocks()[b] == 1


def test_editing_an_order_moves_stock_and_keeps_code_and_date(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]

    def make(name: str, stock: int, cost: int) -> int:
        return client.post(
            "/api/games", headers=headers, json={"name": name, "price": 500000, "import_price": cost, "stock": stock}
        ).json()["id"]

    ito, hints, azul = make("Ito", 3, 300000), make("Hints", 1, 200000), make("Azul", 2, 400000)
    stocks = lambda: {g["id"]: g["stock"] for g in client.get("/api/games").json()["items"]}  # noqa: E731
    created = client.post(
        "/api/orders",
        headers=headers,
        json={
            "customer": {"name": "Lộc", "phone": "0938998362"},
            "note": "COD",
            "items": [{"game_id": ito, "quantity": 2}, {"game_id": hints, "quantity": 1}],
        },
    ).json()
    code = created["order_code"]
    date = created["items"][0]["created_at"]
    assert stocks() == {ito: 1, hints: 0, azul: 2}

    # The admin raises Ito's import price after the sale: editing must keep the old cost on Ito
    client.put(f"/api/games/{ito}", headers=headers, json={"import_price": 350000})

    # Fix: Ito 2 -> 3 (uses the 2 given back + 1 in stock), drop Hints, add Azul, other customer, new note
    res = client.put(
        f"/api/orders/{code}",
        headers=headers,
        json={
            "customer": {"name": "Lộc Xuân", "phone": "0938998363", "address": "Q5"},
            "note": "Giao trực tiếp",
            "items": [{"game_id": ito, "quantity": 3, "sale_price": 480000}, {"game_id": azul, "quantity": 1}],
        },
    )
    assert res.status_code == 200, res.text
    assert stocks() == {ito: 0, hints: 1, azul: 1}
    lines = client.get("/api/orders", headers=headers).json()["items"]
    assert {line["order_code"] for line in lines} == {code}
    assert {line["created_at"] for line in lines} == {date}
    by_game = {line["game_id"]: line for line in lines}
    assert by_game[ito]["quantity"] == 3 and by_game[ito]["sale_price"] == 480000
    assert by_game[ito]["cost_price"] == 300000  # cost from the original sale
    assert by_game[azul]["cost_price"] == 400000  # new line: current import price
    assert all(line["note"] == "Giao trực tiếp" and line["customer_phone"] == "0938998363" for line in lines)

    # Not enough stock -> 400 and NOTHING changes (old lines and stock stay as they were)
    before_lines = client.get("/api/orders", headers=headers).json()["items"]
    bad = client.put(
        f"/api/orders/{code}",
        headers=headers,
        json={"customer": {"name": "Lộc Xuân", "phone": "0938998363"}, "items": [{"game_id": azul, "quantity": 5}]},
    )
    assert bad.status_code == 400 and "Azul" in bad.json()["detail"]
    assert stocks() == {ito: 0, hints: 1, azul: 1}
    assert client.get("/api/orders", headers=headers).json()["items"] == before_lines

    assert client.put("/api/orders/DH000000-XXXXXX", headers=headers, json={"buyer_name": "x", "items": [{"game_id": ito}]}).status_code == 404
    assert client.put(f"/api/orders/{code}", json={"buyer_name": "x", "items": [{"game_id": ito}]}).status_code == 401


def test_discounts_are_recorded_and_never_below_cost(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    g = client.post(
        "/api/games",
        headers=headers,
        json={"name": "Oath", "price": 1_300_000, "import_price": 1_000_000, "member_price": 1_200_000, "stock": 1},
    ).json()

    assert client.post(f"/api/games/{g['id']}/discount", headers=headers, json={"price": 1_400_000}).status_code == 400
    assert client.post(f"/api/games/{g['id']}/discount", headers=headers, json={"price": 900_000}).status_code == 400

    res = client.post(f"/api/games/{g['id']}/discount", headers=headers, json={"price": 1_170_000, "member_price": 1_070_000})
    assert res.status_code == 200
    assert res.json()["price"] == 1_170_000 and res.json()["member_price"] == 1_070_000

    # A manual price edit is recorded too; editing other fields is not
    client.put(f"/api/games/{g['id']}", headers=headers, json={"price": 1_150_000})
    client.put(f"/api/games/{g['id']}", headers=headers, json={"category": "Strategy"})
    history = client.get("/api/games/price-changes", headers=headers).json()["items"]
    assert [(h["old_price"], h["new_price"], h["reason"]) for h in history] == [
        (1_300_000, 1_170_000, "slow_stock"),
        (1_170_000, 1_150_000, "manual"),
    ]
    assert history[0]["old_member_price"] == 1_200_000 and history[0]["new_member_price"] == 1_070_000

    # Member price is never left above the new price
    g2 = client.post(
        "/api/games", headers=headers, json={"name": "Root", "price": 1_000_000, "import_price": 600_000, "member_price": 950_000}
    ).json()
    assert client.post(f"/api/games/{g2['id']}/discount", headers=headers, json={"price": 900_000}).json()["member_price"] == 900_000
    assert client.get("/api/games/price-changes").status_code == 401


def test_import_dates_initial_stock_and_restock(isolated_env) -> None:
    from datetime import date, timedelta

    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    today = date.today()

    # Opening stock becomes the first import, dated as typed (default: today)
    g = client.post(
        "/api/games",
        headers=headers,
        json={"name": "Azul", "price": 600000, "import_price": 400000, "stock": 3, "import_date": "2026-10-01"},
    ).json()
    g2 = client.post("/api/games", headers=headers, json={"name": "Root", "price": 900000, "stock": 2}).json()
    client.post("/api/games", headers=headers, json={"name": "Đang về", "price": 900000, "stock": 0, "incoming": True})
    imports = client.get("/api/inventory/imports", headers=headers).json()["items"]
    by_game = {i["game_id"]: i for i in imports}
    assert len(imports) == 2  # no stock -> no import
    assert by_game[g["id"]]["quantity"] == 3 and by_game[g["id"]]["unit_cost"] == 400000
    assert by_game[g["id"]]["note"] == "Nhập lần đầu"
    assert by_game[g["id"]]["created_at"].startswith("2026-10-01T05:00")  # noon in Vietnam, stored as UTC
    assert by_game[g2["id"]]["created_at"][:10] in (str(today), str(today - timedelta(days=1)))

    # A later batch with its own date; the list is sorted by import date (newest first)
    res = client.post(
        "/api/inventory/import",
        headers=headers,
        json={"game_id": g["id"], "quantity": 2, "unit_cost": 420000, "import_date": "2026-11-15"},
    )
    assert res.status_code == 200 and res.json()["current_stock"] == 5
    dates = [i["created_at"][:10] for i in client.get("/api/inventory/imports", headers=headers).json()["items"]]
    assert dates == sorted(dates, reverse=True)

    future = str(today + timedelta(days=2))
    assert client.post(
        "/api/inventory/import", headers=headers, json={"game_id": g["id"], "quantity": 1, "import_date": future}
    ).status_code == 422
    bad = client.post("/api/games", headers=headers, json={"name": "X", "price": 1, "stock": 1, "import_date": "15/11/2026"})
    assert bad.status_code == 422
    assert all(game["name"] != "X" for game in client.get("/api/games").json()["items"])  # rolled back


def test_stocktake_logs_differences_and_private_settings(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    a = client.post("/api/games", headers=headers, json={"name": "Azul", "price": 600000, "import_price": 400000, "stock": 5}).json()
    b = client.post("/api/games", headers=headers, json={"name": "Root", "price": 900000, "import_price": 600000, "stock": 2}).json()

    res = client.post(
        "/api/inventory/stocktake",
        headers=headers,
        json={
            "items": [
                {"game_id": a["id"], "counted": 4, "reason": "damaged", "note": "hộp móp"},
                {"game_id": b["id"], "counted": 2},  # matches -> nothing logged
            ]
        },
    )
    assert res.status_code == 200 and res.json()["changed"] == [{"game_id": a["id"], "name": "Azul", "difference": -1}]
    stocks = {g["id"]: g["stock"] for g in client.get("/api/games").json()["items"]}
    assert stocks == {a["id"]: 4, b["id"]: 2}
    adj = client.get("/api/inventory/adjustments", headers=headers).json()["items"]
    assert [(x["game_name"], x["previous_stock"], x["counted_stock"], x["difference"], x["unit_cost"], x["reason"]) for x in adj] == [
        ("Azul", 5, 4, -1, 400000, "damaged")
    ]
    bad = client.post("/api/inventory/stocktake", headers=headers, json={"items": [{"game_id": a["id"], "counted": 1}, {"game_id": 999, "counted": 1}]})
    assert bad.status_code == 404
    assert {g["id"]: g["stock"] for g in client.get("/api/games").json()["items"]}[a["id"]] == 4  # all or nothing
    assert client.post("/api/inventory/stocktake", json={"items": []}).status_code == 401

    # Operating cost and revenue target are admin-only settings
    client.put("/api/settings", headers=headers, json={"monthly_operating_cost": "1000000", "monthly_revenue_target": "20000000"})
    assert "monthly_operating_cost" not in client.get("/api/settings").json()
    assert client.get("/api/settings", headers=headers).json()["monthly_operating_cost"] == "1000000"


def test_game_language_defaults_to_english(isolated_env) -> None:
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    en = client.post("/api/games", headers=headers, json={"name": "Azul", "price": 1}).json()
    zh = client.post("/api/games", headers=headers, json={"name": "Ito CN", "price": 1, "language": "zh"}).json()
    assert en["language"] == "en" and zh["language"] == "zh"
    assert client.put(f"/api/games/{en['id']}", headers=headers, json={"language": "de"}).json()["language"] == "de"
    assert client.post("/api/games", headers=headers, json={"name": "X", "price": 1, "language": "jp"}).status_code == 422
    assert {g["name"]: g["language"] for g in client.get("/api/games").json()["items"]} == {"Azul": "de", "Ito CN": "zh"}
