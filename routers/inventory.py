"""Inventory, orders, settings, and admin stats API router."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field

from database import get_connection, normalize_text, slugify, utc_now_iso
from routers.member_auth import (
    MEMBER_TOKEN_HEADER,
    member_code_for,
    member_from_token,
    revoke_member_sessions,
)

router = APIRouter(prefix="/api", tags=["inventory"])

_CHALLENGES: dict[str, tuple[str, float]] = {}
_FAILED_ATTEMPTS: dict[str, list[float]] = {}
_LOCKED_UNTIL: dict[str, float] = {}
_CHALLENGE_TTL_SECONDS = 300
_SESSION_TTL_SECONDS = 86400
_MAX_FAILED_ATTEMPTS = 5
_ATTEMPT_WINDOW_SECONDS = 300
_LOCKOUT_SECONDS = 300
_CAPTCHA_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def get_admin_passcode() -> str:
    return os.getenv("ADMIN_PASSCODE", "129852")


def _ensure_sessions_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS admin_sessions (
            token_hash TEXT PRIMARY KEY,
            expires_at REAL NOT NULL,
            created_at TEXT NOT NULL
        )
        """
    )


def _issue_admin_token() -> str:
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    now = time.time()
    with get_connection() as conn:
        _ensure_sessions_table(conn)
        conn.execute("DELETE FROM admin_sessions WHERE expires_at <= ?", (now,))
        conn.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)",
            (token_hash, now + _SESSION_TTL_SECONDS, utc_now_iso()),
        )
    return token


def _verify_admin_token(token: str) -> bool:
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    now = time.time()
    with get_connection() as conn:
        _ensure_sessions_table(conn)
        row = conn.execute(
            "SELECT expires_at FROM admin_sessions WHERE token_hash = ?",
            (token_hash,),
        ).fetchone()
        if not row or float(row["expires_at"]) <= now:
            if row:
                conn.execute("DELETE FROM admin_sessions WHERE token_hash = ?", (token_hash,))
            return False
        return True


def is_admin_authorization(authorization: str | None) -> bool:
    """True when the header carries a valid admin Bearer session token."""
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        return bool(token) and _verify_admin_token(token)
    return False


def require_admin(authorization: str | None = Header(default=None)) -> None:
    """Verify the admin Bearer session token.

    The passcode itself is only accepted by /admin/verify, which enforces the captcha and
    the failed-attempt lockout — never as a per-request header (that would allow brute force).
    """
    if is_admin_authorization(authorization):
        return
    raise HTTPException(status_code=401, detail="Phiên đăng nhập quản trị không hợp lệ hoặc đã hết hạn.")


class VerifyRequest(BaseModel):
    passcode: str | None = None
    nonce: str | None = None
    proof: str | None = None
    captcha: str | None = None


# Language of a game's edition: English (default), Chinese, French, German, Italian.
GameLanguage = Literal["en", "zh", "fr", "de", "it"]


class GameCreate(BaseModel):
    name: str = Field(..., min_length=1)
    slug: str | None = None
    condition: Literal["new", "used"] = "new"
    category: str = ""
    players: str = ""
    playtime: str = ""
    price: float = Field(default=0, ge=0)
    import_price: float = Field(default=0, ge=0)
    stock: int = Field(default=0, ge=0)
    image_url: str = ""
    description: str = ""
    bgg_url: str = ""
    bgg_rating: float | None = None
    bgg_weight: float | None = None
    incoming: bool = False  # on its way to the shop ("Đang về"), can be pre-ordered
    incoming_eta: str = ""  # free text ETA shown to customers, e.g. "tháng 12"
    member_price: float | None = Field(default=None, ge=0)  # None = not offered to members
    language: GameLanguage = "en"
    import_date: str | None = None  # when the initial stock arrived (YYYY-MM-DD); empty = today


class GameUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1)
    slug: str | None = None
    condition: Literal["new", "used"] | None = None
    category: str | None = None
    players: str | None = None
    playtime: str | None = None
    price: float | None = Field(default=None, ge=0)
    import_price: float | None = Field(default=None, ge=0)
    stock: int | None = Field(default=None, ge=0)
    image_url: str | None = None
    description: str | None = None
    bgg_url: str | None = None
    bgg_rating: float | None = None
    bgg_weight: float | None = None
    incoming: bool | None = None
    incoming_eta: str | None = None
    member_price: float | None = Field(default=None, ge=0)  # send null to remove from member list
    language: GameLanguage | None = None


class MemberPriceItem(BaseModel):
    game_id: int
    member_price: float | None = Field(default=None, ge=0)


class MemberPricesUpdate(BaseModel):
    items: list[MemberPriceItem]


class StockImportCreate(BaseModel):
    game_id: int
    quantity: int = Field(..., gt=0)
    unit_cost: float | None = Field(default=None, ge=0)
    note: str = ""
    import_date: str | None = None  # YYYY-MM-DD (shop's local date); empty = today


# Dates typed in the admin are the shop's local (Vietnam) dates.
_SHOP_TZ = timezone(timedelta(hours=7))


def _import_timestamp(import_date: str | None) -> str:
    """Timestamp stored for a stock import: now for today (or no date), else noon of that day
    (shop time). Future dates are refused."""
    now = datetime.now(_SHOP_TZ)
    if not import_date or not import_date.strip():
        return utc_now_iso()
    try:
        day = datetime.strptime(import_date.strip(), "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=422, detail="Ngày nhập không hợp lệ (định dạng YYYY-MM-DD).") from None
    if day > now.date():
        raise HTTPException(status_code=422, detail="Ngày nhập không được ở tương lai.")
    if day == now.date():
        return utc_now_iso()
    return datetime(day.year, day.month, day.day, 12, tzinfo=_SHOP_TZ).astimezone(timezone.utc).isoformat()


class OrderItemCreate(BaseModel):
    game_id: int
    quantity: int = Field(default=1, gt=0)
    sale_price: float | None = Field(default=None, ge=0)


class CustomerIn(BaseModel):
    name: str = Field(..., min_length=1)
    phone: str = Field(..., min_length=1)
    facebook_url: str = ""
    address: str = ""


class CustomerCreate(CustomerIn):
    note: str = ""
    is_member: bool = False
    birthday: str = ""  # YYYY-MM-DD; the member code is derived from it


class CustomerUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1)
    phone: str | None = Field(default=None, min_length=1)
    facebook_url: str | None = None
    address: str | None = None
    note: str | None = None
    is_member: bool | None = None
    birthday: str | None = None  # "" removes it (and with it the member code)


class OrderCreate(BaseModel):
    """One checkout: a buyer and one or more games.

    Send ``customer`` (name + phone, matched to the customers table by phone) and ``items``
    for a multi-game order. The older shapes (``buyer_name`` / ``buyer_contact``, and
    ``game_id`` / ``quantity`` / ``sale_price`` at the top level) still work.
    """

    customer: CustomerIn | None = None
    buyer_name: str = ""
    buyer_contact: str = ""
    note: str = ""
    items: list[OrderItemCreate] | None = None
    game_id: int | None = None
    quantity: int = Field(default=1, gt=0)
    sale_price: float | None = Field(default=None, ge=0)


def _unique_slug(conn: sqlite3.Connection, base_slug: str, exclude_id: int | None = None) -> str:
    candidate = slugify(base_slug)
    suffix = 1
    while True:
        if exclude_id is None:
            row = conn.execute("SELECT id FROM games WHERE slug = ?", (candidate,)).fetchone()
        else:
            row = conn.execute(
                "SELECT id FROM games WHERE slug = ? AND id != ?", (candidate, exclude_id)
            ).fetchone()
        if not row:
            return candidate
        suffix += 1
        candidate = f"{slugify(base_slug)}-{suffix}"


def _row_to_dict(row: sqlite3.Row) -> dict:
    data = dict(row)
    if "incoming" in data:
        data["incoming"] = bool(data["incoming"])
    return data


def _generate_captcha_code(length: int = 5) -> str:
    return "".join(secrets.choice(_CAPTCHA_ALPHABET) for _ in range(length))


def _render_captcha_svg(code: str) -> str:
    colors = ("#183b43", "#11585e", "#9a3412", "#3f3f46", "#1e3a8a")
    lines: list[str] = []
    for _ in range(5):
        x1 = secrets.randbelow(30)
        y1 = secrets.randbelow(48)
        x2 = 120 + secrets.randbelow(36)
        y2 = secrets.randbelow(48)
        stroke = secrets.choice(("#cbd5e1", "#d6d3d1", "#fed7aa", "#99f6e4"))
        lines.append(
            f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" '
            f'stroke="{stroke}" stroke-width="1.6" stroke-linecap="round"/>'
        )

    chars: list[str] = []
    for idx, ch in enumerate(code):
        x = 18 + idx * 26 + secrets.randbelow(5)
        y = 31 + secrets.randbelow(6) - 3
        rot = secrets.randbelow(28) - 14
        fill = secrets.choice(colors)
        chars.append(
            f'<text x="{x}" y="{y}" fill="{fill}" font-family="monospace, sans-serif" '
            f'font-size="24" font-weight="800" transform="rotate({rot} {x} {y})">{ch}</text>'
        )

    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="156" height="48" viewBox="0 0 156 48">'
        '<rect width="156" height="48" rx="8" fill="#f5f5f4" stroke="#d6d3d1" stroke-width="1"/>'
        f'{"".join(lines)}{"".join(chars)}'
        "</svg>"
    )
    encoded = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{encoded}"


def _trusted_proxies() -> set[str]:
    raw = os.getenv("TRUSTED_PROXIES", "127.0.0.1,::1")
    return {part.strip() for part in raw.split(",") if part.strip()}


def client_ip(request: Request) -> str:
    """Real client IP.

    Proxy headers are only honoured when the direct peer is a trusted reverse proxy
    (Nginx on the same VPS by default); otherwise anyone could fake their IP and dodge
    rate limits. Nginx must set `X-Real-IP $remote_addr` (or append to X-Forwarded-For).
    """
    peer = request.client.host if request.client else "unknown"
    if peer not in _trusted_proxies():
        return peer
    real_ip = request.headers.get("x-real-ip", "").strip()
    if real_ip:
        return real_ip
    # The proxy appends the address it saw last; earlier entries are client-controlled.
    forwarded = [p.strip() for p in request.headers.get("x-forwarded-for", "").split(",") if p.strip()]
    return forwarded[-1] if forwarded else peer


_client_ip = client_ip


def _record_failed_attempt(ip: str) -> None:
    now = time.time()
    recent = [t for t in _FAILED_ATTEMPTS.get(ip, []) if now - t < _ATTEMPT_WINDOW_SECONDS]
    recent.append(now)
    if len(recent) >= _MAX_FAILED_ATTEMPTS:
        _LOCKED_UNTIL[ip] = now + _LOCKOUT_SECONDS
        _FAILED_ATTEMPTS.pop(ip, None)
    else:
        _FAILED_ATTEMPTS[ip] = recent


@router.get("/admin/challenge")
def get_admin_challenge() -> dict:
    now = time.time()
    expired = [k for k, (_, exp) in _CHALLENGES.items() if exp <= now]
    for k in expired:
        _CHALLENGES.pop(k, None)
    nonce = secrets.token_hex(16)
    captcha_code = _generate_captcha_code()
    _CHALLENGES[nonce] = (captcha_code, now + _CHALLENGE_TTL_SECONDS)
    return {
        "nonce": nonce,
        "captcha_image": _render_captcha_svg(captcha_code),
    }


@router.post("/admin/verify")
def verify_admin(payload: VerifyRequest, request: Request) -> dict:
    now = time.time()
    ip = _client_ip(request)
    locked_until = _LOCKED_UNTIL.get(ip, 0.0)
    if locked_until > now:
        remaining = max(1, int(locked_until - now))
        raise HTTPException(
            status_code=429,
            detail=f"Nhập sai quá nhiều lần. Vui lòng thử lại sau {remaining} giây.",
        )

    if not payload.nonce or not payload.captcha:
        raise HTTPException(status_code=400, detail="Vui lòng nhập đầy đủ mã xác nhận CAPTCHA.")

    challenge_entry = _CHALLENGES.pop(payload.nonce, None)
    if not challenge_entry or challenge_entry[1] <= now:
        raise HTTPException(status_code=401, detail="Phiên xác thực hết hạn, vui lòng thử lại.")

    expected_captcha = challenge_entry[0]
    if not hmac.compare_digest(payload.captcha.strip().upper(), expected_captcha):
        _record_failed_attempt(ip)
        raise HTTPException(status_code=401, detail="Mã xác nhận CAPTCHA không đúng.")

    expected_passcode = get_admin_passcode()
    if payload.proof:
        expected_proof = hashlib.sha256(
            f"{payload.nonce}:{expected_passcode}".encode("utf-8")
        ).hexdigest()
        valid = hmac.compare_digest(payload.proof.lower(), expected_proof)
    elif payload.passcode is not None:
        valid = hmac.compare_digest(payload.passcode, expected_passcode)
    else:
        raise HTTPException(status_code=400, detail="Thiếu thông tin xác thực.")

    if not valid:
        _record_failed_attempt(ip)
        raise HTTPException(status_code=401, detail="Sai mã passcode quản trị.")

    _FAILED_ATTEMPTS.pop(ip, None)
    _LOCKED_UNTIL.pop(ip, None)
    token = _issue_admin_token()
    return {"ok": True, "token": token}


@router.get("/admin/session", dependencies=[Depends(require_admin)])
def check_admin_session() -> dict:
    return {"ok": True}


@router.post("/admin/logout")
def logout_admin(authorization: str | None = Header(default=None)) -> dict:
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        if token:
            token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
            with get_connection() as conn:
                _ensure_sessions_table(conn)
                conn.execute("DELETE FROM admin_sessions WHERE token_hash = ?", (token_hash,))
    return {"ok": True}


SHOWCASE_SETTING_KEY = "showcase_game_ids"
SHOWCASE_MAX_GAMES = 4


def _normalize_showcase_ids(raw: str) -> str:
    """Keep only unique positive integer game ids (in order), capped at SHOWCASE_MAX_GAMES."""
    ids: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part.isdigit():
            continue
        game_id = int(part)
        if game_id > 0 and game_id not in ids:
            ids.append(game_id)
    return ",".join(str(i) for i in ids[:SHOWCASE_MAX_GAMES])


# Business numbers only the admin may read (the public settings feed the shop pages).
PRIVATE_SETTING_KEYS = ("monthly_operating_cost", "monthly_revenue_target")


def _public_settings(rows: list[sqlite3.Row], include_private: bool = False) -> dict[str, str]:
    data = {row["key"]: row["value"] for row in rows}
    if not include_private:
        for key in PRIVATE_SETTING_KEYS:
            data.pop(key, None)
    has_key = bool(data.pop("translation_api_key", "").strip())
    data["translation_api_key_configured"] = "true" if has_key else "false"
    has_bgg = bool(data.pop("bgg_api_token", "").strip() or os.getenv("BGG_API_TOKEN", "").strip())
    data["bgg_api_token_configured"] = "true" if has_bgg else "false"
    return data


@router.get("/settings")
def get_settings(authorization: str | None = Header(default=None)) -> dict[str, str]:
    conn = get_connection()
    try:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        return _public_settings(rows, include_private=is_admin_authorization(authorization))
    finally:
        conn.close()


@router.put("/settings", dependencies=[Depends(require_admin)])
def update_settings(payload: dict[str, str]) -> dict[str, str]:
    conn = get_connection()
    try:
        for key, value in payload.items():
            key_str = str(key)
            val_str = str(value)
            if key_str == "translation_api_key_configured":
                continue
            if key_str == "translation_api_key" and not val_str.strip():
                continue
            if key_str == SHOWCASE_SETTING_KEY:
                val_str = _normalize_showcase_ids(val_str)
            conn.execute(
                """
                INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (key_str, val_str),
            )
        conn.commit()
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        return _public_settings(rows, include_private=True)
    finally:
        conn.close()


@router.get("/games")
def list_games(
    search: str = Query(default=""),
    condition: str = Query(default=""),
    in_stock_only: bool = Query(default=False),
    authorization: str | None = Header(default=None),
    x_member_token: str | None = Header(default=None, alias=MEMBER_TOKEN_HEADER),
) -> dict:
    conn = get_connection()
    try:
        clauses: list[str] = []
        params: list[object] = []

        if condition in ("new", "used"):
            clauses.append("condition = ?")
            params.append(condition)

        if in_stock_only:
            clauses.append("stock > 0")

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        rows = conn.execute(
            f"SELECT * FROM games {where_sql} ORDER BY id DESC",
            params,
        ).fetchall()

        items = [_row_to_dict(r) for r in rows]
        if not is_admin_authorization(authorization):
            # Members see member prices (only games that have one); nobody but the admin sees cost.
            is_member = member_from_token(x_member_token) is not None
            for item in items:
                item.pop("import_price", None)
                if not is_member or item.get("member_price") is None:
                    item.pop("member_price", None)
        norm_search = normalize_text(search)
        if norm_search:
            items = [
                item
                for item in items
                if norm_search in normalize_text(item["name"])
                or norm_search in normalize_text(item["category"])
                or norm_search in normalize_text(item["description"])
            ]

        return {"items": items}
    finally:
        conn.close()


@router.put("/games/member-prices", dependencies=[Depends(require_admin)])
def update_member_prices(payload: MemberPricesUpdate) -> dict:
    """Set or clear (null) the member price of many games at once — all or nothing."""
    now = utc_now_iso()
    conn = get_connection()
    try:
        ids = [item.game_id for item in payload.items]
        if ids:
            found = {
                r["id"]
                for r in conn.execute(
                    f"SELECT id FROM games WHERE id IN ({','.join('?' for _ in ids)})", ids
                )
            }
            missing = [i for i in ids if i not in found]
            if missing:
                raise HTTPException(status_code=404, detail=f"Không tìm thấy game #{missing[0]}.")
        changed = 0
        for item in payload.items:
            cursor = conn.execute(
                "UPDATE games SET member_price = ?, updated_at = ? WHERE id = ? AND member_price IS NOT ?",
                (item.member_price, now, item.game_id, item.member_price),
            )
            changed += cursor.rowcount
        conn.commit()
        return {"ok": True, "updated": changed}
    finally:
        conn.close()


@router.post("/games", dependencies=[Depends(require_admin)])
def create_game(payload: GameCreate) -> dict:
    now = utc_now_iso()
    conn = get_connection()
    try:
        slug = _unique_slug(conn, payload.slug or payload.name)
        cursor = conn.execute(
            """
            INSERT INTO games (
                name, slug, condition, category, players, playtime,
                price, import_price, stock, image_url, description,
                bgg_url, bgg_rating, bgg_weight, incoming, incoming_eta, member_price, language,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.name.strip(),
                slug,
                payload.condition,
                payload.category,
                payload.players,
                payload.playtime,
                payload.price,
                payload.import_price,
                payload.stock,
                payload.image_url,
                payload.description,
                payload.bgg_url,
                payload.bgg_rating,
                payload.bgg_weight,
                int(payload.incoming),
                payload.incoming_eta.strip(),
                payload.member_price,
                payload.language,
                now,
                now,
            ),
        )
        if payload.stock > 0:
            # The opening stock is the first import: quantity, cost and arrival date go to the history.
            conn.execute(
                """
                INSERT INTO stock_imports (game_id, quantity, unit_cost, note, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    cursor.lastrowid,
                    payload.stock,
                    payload.import_price,
                    "Nhập lần đầu",
                    _import_timestamp(payload.import_date),
                ),
            )
        conn.commit()
        row = conn.execute("SELECT * FROM games WHERE id = ?", (cursor.lastrowid,)).fetchone()
        return _row_to_dict(row)
    finally:
        conn.close()


@router.put("/games/{game_id}", dependencies=[Depends(require_admin)])
def update_game(game_id: int, payload: GameUpdate) -> dict:
    conn = get_connection()
    try:
        existing = conn.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Không tìm thấy game.")

        updates = payload.model_dump(exclude_unset=True)
        if "name" in updates and updates["name"] is not None:
            updates["name"] = updates["name"].strip()
        if "slug" in updates:
            raw_slug = updates["slug"] or updates.get("name") or existing["name"]
            updates["slug"] = _unique_slug(conn, raw_slug, exclude_id=game_id)

        if updates:
            now = utc_now_iso()
            updates["updated_at"] = now
            set_clause = ", ".join(f"{col} = ?" for col in updates)
            values = list(updates.values()) + [game_id]
            conn.execute(f"UPDATE games SET {set_clause} WHERE id = ?", values)
            if "price" in updates and updates["price"] is not None and float(updates["price"]) != float(existing["price"]):
                _record_price_change(
                    conn,
                    existing,
                    float(updates["price"]),
                    updates.get("member_price", existing["member_price"]),
                    "manual",
                    now,
                )
            conn.commit()

        row = conn.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
        return _row_to_dict(row)
    finally:
        conn.close()


def _record_price_change(
    conn: sqlite3.Connection, game: sqlite3.Row, new_price: float, new_member_price, reason: str, now: str
) -> None:
    conn.execute(
        """
        INSERT INTO price_changes (game_id, old_price, new_price, old_member_price, new_member_price, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (game["id"], game["price"], new_price, game["member_price"], new_member_price, reason, now),
    )


class DiscountIn(BaseModel):
    price: float = Field(..., gt=0)
    member_price: float | None = Field(default=None, ge=0)


@router.get("/games/price-changes", dependencies=[Depends(require_admin)])
def list_price_changes() -> dict:
    """Every price change, oldest first (the inventory analysis shows each game's discount history)."""
    conn = get_connection()
    try:
        rows = conn.execute("SELECT * FROM price_changes ORDER BY created_at, id").fetchall()
        return {"items": [dict(r) for r in rows]}
    finally:
        conn.close()


@router.post("/games/{game_id}/discount", dependencies=[Depends(require_admin)])
def apply_discount(game_id: int, payload: DiscountIn) -> dict:
    """Lower a slow-selling game's price (suggested by the inventory analysis). Never below cost."""
    now = utc_now_iso()
    conn = get_connection()
    try:
        game = conn.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
        if not game:
            raise HTTPException(status_code=404, detail="Không tìm thấy game.")
        if payload.price >= float(game["price"]):
            raise HTTPException(status_code=400, detail="Giá mới phải thấp hơn giá bán hiện tại.")
        cost = float(game["import_price"] or 0)
        if payload.price < cost:
            raise HTTPException(status_code=400, detail=f"Giá mới thấp hơn giá nhập ({cost:,.0f} ₫) — sẽ bán lỗ.".replace(",", "."))
        member_price = game["member_price"] if payload.member_price is None else payload.member_price
        if member_price is not None and member_price > payload.price:
            member_price = payload.price  # members never pay more than everyone else
        conn.execute(
            "UPDATE games SET price = ?, member_price = ?, updated_at = ? WHERE id = ?",
            (payload.price, member_price, now, game_id),
        )
        _record_price_change(conn, game, payload.price, member_price, "slow_stock", now)
        conn.commit()
        row = conn.execute("SELECT * FROM games WHERE id = ?", (game_id,)).fetchone()
        return _row_to_dict(row)
    finally:
        conn.close()


@router.delete("/games/{game_id}", dependencies=[Depends(require_admin)])
def delete_game(game_id: int) -> dict:
    conn = get_connection()
    try:
        existing = conn.execute("SELECT id FROM games WHERE id = ?", (game_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Không tìm thấy game.")
        conn.execute("DELETE FROM games WHERE id = ?", (game_id,))
        conn.commit()
        return {"ok": True, "id": game_id}
    finally:
        conn.close()


@router.post("/inventory/import", dependencies=[Depends(require_admin)])
def import_stock(payload: StockImportCreate) -> dict:
    now = utc_now_iso()
    imported_at = _import_timestamp(payload.import_date)
    conn = get_connection()
    try:
        game = conn.execute("SELECT * FROM games WHERE id = ?", (payload.game_id,)).fetchone()
        if not game:
            raise HTTPException(status_code=404, detail="Không tìm thấy game.")

        unit_cost = payload.unit_cost if payload.unit_cost is not None else game["import_price"]
        new_stock = game["stock"] + payload.quantity

        if payload.unit_cost is not None:
            conn.execute(
                "UPDATE games SET stock = ?, import_price = ?, updated_at = ? WHERE id = ?",
                (new_stock, unit_cost, now, payload.game_id),
            )
        else:
            conn.execute(
                "UPDATE games SET stock = ?, updated_at = ? WHERE id = ?",
                (new_stock, now, payload.game_id),
            )

        cursor = conn.execute(
            """
            INSERT INTO stock_imports (game_id, quantity, unit_cost, note, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (payload.game_id, payload.quantity, unit_cost, payload.note, imported_at),
        )
        conn.commit()

        row = conn.execute(
            """
            SELECT si.*, g.name AS game_name, g.stock AS current_stock
            FROM stock_imports si
            JOIN games g ON g.id = si.game_id
            WHERE si.id = ?
            """,
            (cursor.lastrowid,),
        ).fetchone()
        return _row_to_dict(row)
    finally:
        conn.close()


ADJUSTMENT_REASONS = ("lost", "damaged", "gift", "demo", "miscount", "other")


class StocktakeItem(BaseModel):
    game_id: int
    counted: int = Field(..., ge=0)
    reason: Literal["lost", "damaged", "gift", "demo", "miscount", "other"] = "other"
    note: str = ""


class StocktakeIn(BaseModel):
    items: list[StocktakeItem]


@router.post("/inventory/stocktake", dependencies=[Depends(require_admin)])
def stocktake(payload: StocktakeIn) -> dict:
    """Stock count: set each game's stock to what was actually counted and log the difference
    (with its reason and value at cost). Games whose count matches are left alone. All or nothing."""
    now = utc_now_iso()
    conn = get_connection()
    try:
        changed = []
        for item in payload.items:
            game = conn.execute("SELECT * FROM games WHERE id = ?", (item.game_id,)).fetchone()
            if not game:
                raise HTTPException(status_code=404, detail=f"Không tìm thấy game #{item.game_id}.")
            diff = item.counted - int(game["stock"])
            if diff == 0:
                continue
            conn.execute(
                "UPDATE games SET stock = ?, updated_at = ? WHERE id = ?", (item.counted, now, item.game_id)
            )
            conn.execute(
                """
                INSERT INTO stock_adjustments (game_id, previous_stock, counted_stock, difference, unit_cost,
                                               reason, note, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (item.game_id, game["stock"], item.counted, diff, game["import_price"] or 0, item.reason, item.note.strip(), now),
            )
            changed.append({"game_id": item.game_id, "name": game["name"], "difference": diff})
        conn.commit()
        return {"ok": True, "changed": changed}
    finally:
        conn.close()


@router.get("/inventory/adjustments", dependencies=[Depends(require_admin)])
def list_adjustments() -> dict:
    conn = get_connection()
    try:
        rows = conn.execute(
            """
            SELECT a.*, g.name AS game_name
            FROM stock_adjustments a JOIN games g ON g.id = a.game_id
            ORDER BY a.created_at DESC, a.id DESC
            """
        ).fetchall()
        return {"items": [dict(r) for r in rows]}
    finally:
        conn.close()


@router.get("/inventory/imports", dependencies=[Depends(require_admin)])
def list_stock_imports() -> dict:
    conn = get_connection()
    try:
        rows = conn.execute(
            """
            SELECT si.*, g.name AS game_name
            FROM stock_imports si
            JOIN games g ON g.id = si.game_id
            ORDER BY si.created_at DESC, si.id DESC
            """
        ).fetchall()
        return {"items": [_row_to_dict(r) for r in rows]}
    finally:
        conn.close()


@router.get("/orders", dependencies=[Depends(require_admin)])
def list_orders() -> dict:
    conn = get_connection()
    try:
        rows = conn.execute(f"{_ORDER_SELECT} ORDER BY o.id DESC").fetchall()
        return {"items": [_row_to_dict(r) for r in rows]}
    finally:
        conn.close()


def normalize_phone(raw: str) -> str:
    """Digits only; +84 / 84 prefixes become a leading 0 (0901234567)."""
    digits = "".join(ch for ch in raw if ch.isdigit())
    if digits.startswith("84") and len(digits) in (11, 12):
        digits = "0" + digits[2:]
    return digits


def customer_display_name(name: str, phone: str) -> str:
    """Shop convention: customer name + last 3 digits of the phone (e.g. "Nguyễn Văn A 567")."""
    tail = phone[-3:] if phone else ""
    return f"{name.strip()} {tail}".strip()


def _upsert_customer(conn: sqlite3.Connection, data: CustomerIn, now: str) -> sqlite3.Row:
    phone = normalize_phone(data.phone)
    if not 9 <= len(phone) <= 11:
        raise HTTPException(status_code=422, detail="Số điện thoại không hợp lệ (cần 9–11 chữ số).")
    name = " ".join(data.name.split())
    existing = conn.execute("SELECT * FROM customers WHERE phone = ?", (phone,)).fetchone()
    if existing:
        updates = {"name": name}
        if data.facebook_url.strip():
            updates["facebook_url"] = data.facebook_url.strip()
        if data.address.strip():
            updates["address"] = data.address.strip()
        changed = {k: v for k, v in updates.items() if existing[k] != v}
        if changed:
            changed["updated_at"] = now
            conn.execute(
                f"UPDATE customers SET {', '.join(f'{k} = ?' for k in changed)} WHERE id = ?",
                [*changed.values(), existing["id"]],
            )
        return conn.execute("SELECT * FROM customers WHERE id = ?", (existing["id"],)).fetchone()
    cursor = conn.execute(
        """
        INSERT INTO customers (name, phone, facebook_url, address, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (name, phone, data.facebook_url.strip(), data.address.strip(), now, now),
    )
    return conn.execute("SELECT * FROM customers WHERE id = ?", (cursor.lastrowid,)).fetchone()


def _clean_phone(raw: str) -> str:
    phone = normalize_phone(raw)
    if not 9 <= len(phone) <= 11:
        raise HTTPException(status_code=422, detail="Số điện thoại không hợp lệ (cần 9–11 chữ số).")
    return phone


@router.get("/customers", dependencies=[Depends(require_admin)])
def list_customers(customer_id: int | None = None) -> dict:
    """Every customer with purchase stats (orders, games bought, money spent, first/last order)."""
    where, params = ("WHERE c.id = ?", [customer_id]) if customer_id is not None else ("", [])
    conn = get_connection()
    try:
        rows = conn.execute(
            """
            SELECT
                c.*,
                COUNT(DISTINCT CASE WHEN o.id IS NULL THEN NULL
                                    WHEN o.order_code = '' THEN 'id:' || o.id
                                    ELSE o.order_code END) AS order_count,
                COALESCE(SUM(o.quantity), 0) AS games_bought,
                COALESCE(SUM(o.sale_price * o.quantity), 0) AS total_spent,
                MIN(o.created_at) AS first_order_at,
                MAX(o.created_at) AS last_order_at
            FROM customers c
            LEFT JOIN orders o ON o.customer_id = c.id
            {where}
            GROUP BY c.id
            ORDER BY last_order_at IS NULL, last_order_at DESC, c.name
            """.format(where=where),
            params,
        ).fetchall()
        items = []
        for r in rows:
            data = dict(r)
            data["display_name"] = customer_display_name(r["name"], r["phone"])
            data["is_member"] = bool(r["is_member"])
            items.append(data)
        return {"items": items}
    finally:
        conn.close()


def _get_customer(customer_id: int) -> dict:
    items = list_customers(customer_id)["items"]
    if not items:
        raise HTTPException(status_code=404, detail="Không tìm thấy khách hàng.")
    return items[0]


def _clean_birthday(raw: str) -> str | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        return datetime.strptime(raw, "%Y-%m-%d").date().isoformat()
    except ValueError:
        raise HTTPException(status_code=422, detail="Ngày sinh không hợp lệ (định dạng YYYY-MM-DD).") from None


def _member_code(
    conn: sqlite3.Connection, phone: str, birthday: str | None, exclude_id: int | None = None
) -> str | None:
    """Member code from the shop rule; refuses a code another customer already has."""
    code = member_code_for(phone, birthday)
    if code is None:
        return None
    row = conn.execute(
        "SELECT name, phone FROM customers WHERE member_code = ? AND id IS NOT ?", (code, exclude_id)
    ).fetchone()
    if row:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Mã hội viên {code} trùng với khách {customer_display_name(row['name'], row['phone'])} "
                "(cùng ngày sinh và 4 số cuối SĐT)."
            ),
        )
    return code


def _phone_taken(conn: sqlite3.Connection, phone: str, exclude_id: int | None = None) -> None:
    row = conn.execute(
        "SELECT id, name FROM customers WHERE phone = ? AND id IS NOT ?", (phone, exclude_id)
    ).fetchone()
    if row:
        raise HTTPException(
            status_code=409,
            detail=f"SĐT này đã thuộc khách {customer_display_name(row['name'], phone)}.",
        )


@router.post("/customers", dependencies=[Depends(require_admin)])
def create_customer(payload: CustomerCreate) -> dict:
    now = utc_now_iso()
    phone = _clean_phone(payload.phone)
    conn = get_connection()
    try:
        _phone_taken(conn, phone)
        birthday = _clean_birthday(payload.birthday)
        member_code = _member_code(conn, phone, birthday)
        cursor = conn.execute(
            """
            INSERT INTO customers (name, phone, facebook_url, address, note, is_member, member_since,
                                   birthday, member_code, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                " ".join(payload.name.split()),
                phone,
                payload.facebook_url.strip(),
                payload.address.strip(),
                payload.note.strip(),
                int(payload.is_member),
                now if payload.is_member else None,
                birthday,
                member_code,
                now,
                now,
            ),
        )
        conn.commit()
        new_id = cursor.lastrowid
    finally:
        conn.close()
    return _get_customer(new_id)


@router.put("/customers/{customer_id}", dependencies=[Depends(require_admin)])
def update_customer(customer_id: int, payload: CustomerUpdate) -> dict:
    now = utc_now_iso()
    conn = get_connection()
    try:
        existing = conn.execute("SELECT * FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Không tìm thấy khách hàng.")
        updates: dict = {}
        data = payload.model_dump(exclude_unset=True)
        if data.get("name") is not None:
            updates["name"] = " ".join(data["name"].split())
        if data.get("phone") is not None:
            phone = _clean_phone(data["phone"])
            _phone_taken(conn, phone, exclude_id=customer_id)
            updates["phone"] = phone
        for key in ("facebook_url", "address", "note"):
            if data.get(key) is not None:
                updates[key] = data[key].strip()
        if data.get("birthday") is not None:
            updates["birthday"] = _clean_birthday(data["birthday"])
        # The code follows the phone and birthday, so recompute it whenever either may have changed.
        updates["member_code"] = _member_code(
            conn,
            updates.get("phone", existing["phone"]),
            updates["birthday"] if "birthday" in updates else existing["birthday"],
            exclude_id=customer_id,
        )
        if data.get("is_member") is not None:
            updates["is_member"] = int(data["is_member"])
            if data["is_member"] and not existing["is_member"]:
                updates["member_since"] = now
            elif not data["is_member"]:
                updates["member_since"] = None
        changed = {k: v for k, v in updates.items() if existing[k] != v}
        if changed:
            changed["updated_at"] = now
            conn.execute(
                f"UPDATE customers SET {', '.join(f'{k} = ?' for k in changed)} WHERE id = ?",
                [*changed.values(), customer_id],
            )
            if "member_code" in changed or changed.get("is_member") == 0:
                revoke_member_sessions(conn, customer_id)  # old code / ex-member: log out everywhere
            # Keep the buyer snapshot on this customer's orders in sync with the new name/phone.
            if "name" in changed or "phone" in changed:
                row = conn.execute("SELECT name, phone FROM customers WHERE id = ?", (customer_id,)).fetchone()
                conn.execute(
                    "UPDATE orders SET buyer_name = ?, buyer_contact = ? WHERE customer_id = ?",
                    (row["name"], row["phone"], customer_id),
                )
            conn.commit()
    finally:
        conn.close()
    return _get_customer(customer_id)


@router.delete("/customers/{customer_id}", dependencies=[Depends(require_admin)])
def delete_customer(customer_id: int) -> dict:
    conn = get_connection()
    try:
        existing = conn.execute("SELECT id FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Không tìm thấy khách hàng.")
        has_orders = conn.execute(
            "SELECT 1 FROM orders WHERE customer_id = ? LIMIT 1", (customer_id,)
        ).fetchone()
        if has_orders:
            raise HTTPException(
                status_code=400,
                detail="Khách này đã có đơn hàng nên không xoá được (để giữ lịch sử chi tiêu).",
            )
        revoke_member_sessions(conn, customer_id)
        conn.execute("DELETE FROM customers WHERE id = ?", (customer_id,))
        conn.commit()
        return {"ok": True, "id": customer_id}
    finally:
        conn.close()


def _new_order_code(now: datetime) -> str:
    return f"DH{now:%y%m%d}-{secrets.token_hex(3).upper()}"


_ORDER_SELECT = """
    SELECT
        o.*,
        c.phone AS customer_phone,
        c.facebook_url AS customer_facebook_url,
        c.address AS customer_address,
        g.name AS game_name,
        g.condition AS game_condition,
        (o.sale_price - o.cost_price) * o.quantity AS profit
    FROM orders o
    JOIN games g ON g.id = o.game_id
    LEFT JOIN customers c ON c.id = o.customer_id
"""


def _order_items(payload: OrderCreate) -> tuple[list[OrderItemCreate], bool]:
    if payload.items:
        return payload.items, False
    if payload.game_id is not None:
        item = OrderItemCreate(game_id=payload.game_id, quantity=payload.quantity, sale_price=payload.sale_price)
        return [item], True
    raise HTTPException(status_code=422, detail="Đơn hàng cần ít nhất 1 game.")


def _order_lines_for(conn: sqlite3.Connection, order_ref: str) -> list[sqlite3.Row]:
    """Lines of an order by its code (DH...), or by line id for orders made before order codes."""
    if order_ref.isdigit():
        return conn.execute(
            "SELECT * FROM orders WHERE id = ? AND order_code = ''", (int(order_ref),)
        ).fetchall()
    return conn.execute("SELECT * FROM orders WHERE order_code = ? ORDER BY id", (order_ref,)).fetchall()


def _write_order_lines(
    conn: sqlite3.Connection,
    payload: OrderCreate,
    items: list[OrderItemCreate],
    *,
    order_code: str,
    created_at: str,
    now: str,
    cost_by_game: dict[int, float] | None = None,
) -> list[int]:
    """Check stock for every line (same game on several lines is summed), then insert the lines and
    take the stock. Raises before writing anything when a game is missing or short — callers rely on
    the connection not being committed so the whole order is all-or-nothing."""
    customer_id = None
    buyer_name = payload.buyer_name.strip()
    buyer_contact = payload.buyer_contact
    if payload.customer is not None:
        customer = _upsert_customer(conn, payload.customer, now)
        customer_id = customer["id"]
        buyer_name = customer["name"]
        buyer_contact = customer["phone"]

    games: dict[int, sqlite3.Row] = {}
    wanted: dict[int, int] = {}
    for item in items:
        game = games.get(item.game_id) or conn.execute(
            "SELECT * FROM games WHERE id = ?", (item.game_id,)
        ).fetchone()
        if not game:
            raise HTTPException(status_code=404, detail=f"Không tìm thấy game #{item.game_id}.")
        games[item.game_id] = game
        wanted[item.game_id] = wanted.get(item.game_id, 0) + item.quantity
    for game_id, qty in wanted.items():
        game = games[game_id]
        if game["stock"] < qty:
            raise HTTPException(
                status_code=400,
                detail=f"Không đủ tồn kho {game['name']} (còn {game['stock']}, yêu cầu {qty}).",
            )

    row_ids = []
    for item in items:
        game = games[item.game_id]
        sale_price = item.sale_price if item.sale_price is not None else game["price"]
        # Editing keeps the cost recorded when the game was first sold in this order.
        cost_price = (cost_by_game or {}).get(item.game_id, game["import_price"])
        conn.execute(
            "UPDATE games SET stock = stock - ?, updated_at = ? WHERE id = ?",
            (item.quantity, now, item.game_id),
        )
        cursor = conn.execute(
            """
            INSERT INTO orders (
                game_id, buyer_name, buyer_contact, quantity,
                sale_price, cost_price, note, created_at, order_code, customer_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                item.game_id,
                buyer_name,
                buyer_contact,
                item.quantity,
                sale_price,
                cost_price,
                payload.note,
                created_at,
                order_code,
                customer_id,
            ),
        )
        row_ids.append(cursor.lastrowid)
    return row_ids


def _order_response(conn: sqlite3.Connection, order_code: str, row_ids: list[int], single: bool) -> dict:
    rows = conn.execute(
        f"{_ORDER_SELECT} WHERE o.id IN ({','.join('?' for _ in row_ids)}) ORDER BY o.id",
        row_ids,
    ).fetchall()
    lines = [_row_to_dict(r) for r in rows]
    if single:
        return lines[0]
    return {
        "order_code": order_code,
        "items": lines,
        "total_revenue": sum(r["sale_price"] * r["quantity"] for r in lines),
        "total_profit": sum(r["profit"] for r in lines),
    }


@router.post("/orders", dependencies=[Depends(require_admin)])
def create_order(payload: OrderCreate) -> dict:
    items, single = _order_items(payload)
    if payload.customer is None and not payload.buyer_name.strip():
        raise HTTPException(status_code=422, detail="Vui lòng nhập thông tin khách hàng.")

    now = utc_now_iso()
    order_code = _new_order_code(datetime.now(timezone.utc))
    conn = get_connection()
    try:
        row_ids = _write_order_lines(conn, payload, items, order_code=order_code, created_at=now, now=now)
        conn.commit()
        return _order_response(conn, order_code, row_ids, single)
    finally:
        conn.close()


@router.put("/orders/{order_ref}", dependencies=[Depends(require_admin)])
def update_order(order_ref: str, payload: OrderCreate) -> dict:
    """Edit an order: its old lines give their stock back, then the new lines are checked and
    written — all in one transaction. The order keeps its code and its original date."""
    items, _ = _order_items(payload)
    if payload.customer is None and not payload.buyer_name.strip():
        raise HTTPException(status_code=422, detail="Vui lòng nhập thông tin khách hàng.")

    now = utc_now_iso()
    conn = get_connection()
    try:
        old_lines = _order_lines_for(conn, order_ref)
        if not old_lines:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn hàng (có thể đã bị huỷ).")
        order_code = old_lines[0]["order_code"] or _new_order_code(datetime.now(timezone.utc))
        created_at = old_lines[0]["created_at"]
        cost_by_game = {line["game_id"]: line["cost_price"] for line in old_lines}

        for line in old_lines:
            conn.execute(
                "UPDATE games SET stock = stock + ?, updated_at = ? WHERE id = ?",
                (line["quantity"], now, line["game_id"]),
            )
        conn.executemany("DELETE FROM orders WHERE id = ?", [(line["id"],) for line in old_lines])

        row_ids = _write_order_lines(
            conn,
            payload,
            items,
            order_code=order_code,
            created_at=created_at,
            now=now,
            cost_by_game=cost_by_game,
        )
        conn.commit()
        return _order_response(conn, order_code, row_ids, single=False)
    finally:
        conn.close()  # no commit on error -> SQLite rolls everything back


@router.delete("/orders/{order_ref}", dependencies=[Depends(require_admin)])
def delete_order(order_ref: str) -> dict:
    """Cancel a whole order (e.g. entered by mistake): its lines are deleted and every game gets
    its stock back. ``order_ref`` is the order code (DH...) or, for orders made before order codes
    existed, the line id. All or nothing; the customer record is kept."""
    now = utc_now_iso()
    conn = get_connection()
    try:
        lines = _order_lines_for(conn, order_ref)
        if not lines:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn hàng (có thể đã được huỷ).")

        restored: dict[int, int] = {}
        for line in lines:
            restored[line["game_id"]] = restored.get(line["game_id"], 0) + int(line["quantity"])
        for game_id, qty in restored.items():
            conn.execute(
                "UPDATE games SET stock = stock + ?, updated_at = ? WHERE id = ?", (qty, now, game_id)
            )
        conn.executemany("DELETE FROM orders WHERE id = ?", [(line["id"],) for line in lines])
        conn.commit()

        games = {
            r["id"]: r
            for r in conn.execute(
                f"SELECT id, name, stock FROM games WHERE id IN ({','.join('?' for _ in restored)})",
                list(restored),
            )
        }
        return {
            "ok": True,
            "order_ref": order_ref,
            "deleted_lines": len(lines),
            "restored": [
                {"game_id": gid, "name": games[gid]["name"], "quantity": qty, "stock": games[gid]["stock"]}
                for gid, qty in restored.items()
                if gid in games
            ],
        }
    finally:
        conn.close()


@router.get("/admin/stats", dependencies=[Depends(require_admin)])
def get_admin_stats() -> dict:
    conn = get_connection()
    try:
        game_row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_games,
                COALESCE(SUM(stock), 0) AS total_stock,
                COALESCE(SUM(CASE WHEN stock <= 0 AND incoming = 0 THEN 1 ELSE 0 END), 0) AS out_of_stock_count,
                COALESCE(SUM(CASE WHEN incoming = 1 THEN 1 ELSE 0 END), 0) AS incoming_count
            FROM games
            """
        ).fetchone()

        order_row = conn.execute(
            """
            SELECT
                COUNT(DISTINCT CASE WHEN order_code = '' THEN 'id:' || id ELSE order_code END) AS total_orders,
                COALESCE(SUM(sale_price * quantity), 0) AS total_revenue,
                COALESCE(SUM(cost_price * quantity), 0) AS total_cost
            FROM orders
            """
        ).fetchone()

        pending_row = conn.execute(
            "SELECT COUNT(*) AS pending_rules_count FROM translated_rules WHERE status = 'pending'"
        ).fetchone()

        total_revenue = float(order_row["total_revenue"])
        total_cost = float(order_row["total_cost"])

        return {
            "total_games": int(game_row["total_games"]),
            "total_stock": int(game_row["total_stock"]),
            "out_of_stock_count": int(game_row["out_of_stock_count"]),
            "incoming_count": int(game_row["incoming_count"]),
            "total_orders": int(order_row["total_orders"]),
            "total_revenue": total_revenue,
            "total_cost": total_cost,
            "estimated_profit": total_revenue - total_cost,
            "pending_rules_count": int(pending_row["pending_rules_count"]),
        }
    finally:
        conn.close()
