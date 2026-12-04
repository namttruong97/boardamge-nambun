"""Member login (member code + captcha) and who may see which prices."""

from __future__ import annotations

from fastapi.testclient import TestClient

import routers.inventory as inv


def _login(client: TestClient, code: str, captcha: str | None = None):
    chal = client.get("/api/member/challenge").json()
    real = inv._CHALLENGES[chal["nonce"]][0]
    return client.post(
        "/api/member/verify",
        json={"code": code, "nonce": chal["nonce"], "captcha": real if captcha is None else captcha},
    )


def _setup(isolated_env):
    client: TestClient = isolated_env["client"]
    headers = isolated_env["headers"]
    for name, price, member in (("Azul", 600000, 540000), ("Root", 1200000, None)):
        client.post(
            "/api/games",
            headers=headers,
            json={"name": name, "price": price, "import_price": 300000, "stock": 1, "member_price": member},
        )
    hoa = client.post(
        "/api/customers",
        headers=headers,
        json={"name": "Hoa", "phone": "0912345678", "is_member": True, "birthday": "1995-03-07"},
    ).json()
    return client, headers, hoa


def test_member_sees_member_prices_but_never_cost(isolated_env) -> None:
    client, headers, hoa = _setup(isolated_env)
    assert hoa["member_code"] == "075678"  # day 07 + last 4 of the phone
    assert hoa["birthday"] == "1995-03-07"

    res = _login(client, " 07 5678 ")
    assert res.status_code == 200
    token = res.json()["token"]
    assert res.json()["member"]["display_name"] == "Hoa 678"
    mh = {"X-Member-Token": token}

    assert client.get("/api/member/me", headers=mh).json()["member"]["name"] == "Hoa"
    games = {g["name"]: g for g in client.get("/api/games", headers=mh).json()["items"]}
    assert games["Azul"]["member_price"] == 540000
    assert "member_price" not in games["Root"]  # no member price = not offered to members
    assert all("import_price" not in g for g in games.values())

    public = client.get("/api/games").json()["items"]
    assert all("member_price" not in g and "import_price" not in g for g in public)
    bogus = client.get("/api/games", headers={"X-Member-Token": "nope"}).json()["items"]
    assert all("member_price" not in g for g in bogus)

    client.post("/api/member/logout", headers=mh)
    assert client.get("/api/member/me", headers=mh).status_code == 401


def test_member_login_rejects_bad_code_captcha_and_non_members(isolated_env) -> None:
    client, headers, hoa = _setup(isolated_env)
    assert _login(client, "075678", captcha="WRONG").status_code == 401
    assert _login(client, "085678").status_code == 401

    # Ex-members cannot log in, and existing sessions stop working
    token = _login(client, "075678").json()["token"]
    client.put(f"/api/customers/{hoa['id']}", headers=headers, json={"is_member": False})
    assert client.get("/api/member/me", headers={"X-Member-Token": token}).status_code == 401
    assert _login(client, "075678").status_code == 401

    # A new phone number gives a new code and logs the member out everywhere
    client.put(f"/api/customers/{hoa['id']}", headers=headers, json={"is_member": True})
    token = _login(client, "075678").json()["token"]
    updated = client.put(f"/api/customers/{hoa['id']}", headers=headers, json={"phone": "0912340001"}).json()
    assert updated["member_code"] == "070001"
    assert client.get("/api/member/me", headers={"X-Member-Token": token}).status_code == 401
    assert _login(client, "075678").status_code == 401
    assert _login(client, "070001").status_code == 200

    # So does a new birthday
    updated = client.put(f"/api/customers/{hoa['id']}", headers=headers, json={"birthday": "1995-03-21"}).json()
    assert updated["member_code"] == "210001"


def test_member_codes_follow_birthday_and_are_unique(isolated_env) -> None:
    client, headers, hoa = _setup(isolated_env)
    # Same day of birth + same last 4 digits as Hoa -> same code -> refused
    other = client.post("/api/customers", headers=headers, json={"name": "Nam", "phone": "0987655678"}).json()
    assert other["member_code"] is None  # no birthday yet = no code
    dup = client.put(f"/api/customers/{other['id']}", headers=headers, json={"birthday": "2001-11-07"})
    assert dup.status_code == 409 and "075678" in dup.json()["detail"]
    ok = client.put(f"/api/customers/{other['id']}", headers=headers, json={"birthday": "2001-11-08"})
    assert ok.json()["member_code"] == "085678"
    bad = client.put(f"/api/customers/{other['id']}", headers=headers, json={"birthday": "31/12/2001"})
    assert bad.status_code == 422
    cleared = client.put(f"/api/customers/{hoa['id']}", headers=headers, json={"birthday": ""})
    assert cleared.json()["member_code"] is None and cleared.json()["birthday"] is None


def test_member_login_locks_out_after_repeated_failures(isolated_env) -> None:
    client, _, _ = _setup(isolated_env)
    for _ in range(5):
        assert _login(client, "999999").status_code == 401
    assert _login(client, "075678").status_code == 429
    # The admin login keeps its own counter
    chal = client.get("/api/admin/challenge").json()
    res = client.post(
        "/api/admin/verify",
        json={"nonce": chal["nonce"], "passcode": "testpass2026", "captcha": inv._CHALLENGES[chal["nonce"]][0]},
    )
    assert res.status_code == 200
