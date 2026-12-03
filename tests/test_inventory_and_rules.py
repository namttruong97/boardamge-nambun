"""Comprehensive tests for inventory, orders, settings, stats, and translated rules APIs."""

from __future__ import annotations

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
    assert len(imports_list) == 1
    assert imports_list[0]["game_name"] == "Catan Tiếng Việt"
    assert imports_list[0]["quantity"] == 3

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

    # 2. Re-upload identical PDF -> returns cached response immediately
    cached_resp = client.post(
        "/api/translate",
        files={"file": ("tm_rules_copy.pdf", pdf_bytes, "application/pdf")},
        data={"provider": "google", "game_name": "Duplicate"},
    )
    assert cached_resp.status_code == 200
    cached_json = cached_resp.json()
    assert cached_json["cached"] is True
    assert cached_json["job_id"] == f"cached-{rule_id}"
    assert cached_json["rule_id"] == rule_id
    assert cached_json["rule"]["game_name"] == "Chinh Phục Sao Hỏa"

    # 3. Pending rule is NOT in public search yet
    assert client.get("/api/rules/search?q=sao hoa").json()["items"] == []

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
    assert search_fuzzy[0]["preview_url"] == f"/api/rules/{rule_id}/preview"
    assert search_fuzzy[0]["download_url"] == f"/api/rules/{rule_id}/download"

    # 6. Preview & download endpoints return PDF
    prev = client.get(f"/api/rules/{rule_id}/preview")
    assert prev.status_code == 200
    assert prev.headers["content-type"] == "application/pdf"
    assert prev.content.startswith(b"%PDF")

    dl = client.get(f"/api/rules/{rule_id}/download")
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
