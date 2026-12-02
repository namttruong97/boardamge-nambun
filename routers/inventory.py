"""Inventory, orders, settings, and admin stats API router."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field

from database import get_connection, normalize_text, slugify, utc_now_iso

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


class StockImportCreate(BaseModel):
    game_id: int
    quantity: int = Field(..., gt=0)
    unit_cost: float | None = Field(default=None, ge=0)
    note: str = ""


class OrderCreate(BaseModel):
    game_id: int
    buyer_name: str = Field(..., min_length=1)
    buyer_contact: str = ""
    quantity: int = Field(default=1, gt=0)
    sale_price: float | None = Field(default=None, ge=0)
    note: str = ""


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


def _public_settings(rows: list[sqlite3.Row]) -> dict[str, str]:
    data = {row["key"]: row["value"] for row in rows}
    has_key = bool(data.pop("translation_api_key", "").strip())
    data["translation_api_key_configured"] = "true" if has_key else "false"
    has_bgg = bool(data.pop("bgg_api_token", "").strip() or os.getenv("BGG_API_TOKEN", "").strip())
    data["bgg_api_token_configured"] = "true" if has_bgg else "false"
    return data


@router.get("/settings")
def get_settings() -> dict[str, str]:
    conn = get_connection()
    try:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        return _public_settings(rows)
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
        return _public_settings(rows)
    finally:
        conn.close()


@router.get("/games")
def list_games(
    search: str = Query(default=""),
    condition: str = Query(default=""),
    in_stock_only: bool = Query(default=False),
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
                bgg_url, bgg_rating, bgg_weight, incoming, incoming_eta, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                now,
                now,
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
            updates["updated_at"] = utc_now_iso()
            set_clause = ", ".join(f"{col} = ?" for col in updates)
            values = list(updates.values()) + [game_id]
            conn.execute(f"UPDATE games SET {set_clause} WHERE id = ?", values)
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
            (payload.game_id, payload.quantity, unit_cost, payload.note, now),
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


@router.get("/inventory/imports", dependencies=[Depends(require_admin)])
def list_stock_imports() -> dict:
    conn = get_connection()
    try:
        rows = conn.execute(
            """
            SELECT si.*, g.name AS game_name
            FROM stock_imports si
            JOIN games g ON g.id = si.game_id
            ORDER BY si.id DESC
            """
        ).fetchall()
        return {"items": [_row_to_dict(r) for r in rows]}
    finally:
        conn.close()


@router.get("/orders", dependencies=[Depends(require_admin)])
def list_orders() -> dict:
    conn = get_connection()
    try:
        rows = conn.execute(
            """
            SELECT
                o.*,
                g.name AS game_name,
                g.condition AS game_condition,
                (o.sale_price - o.cost_price) * o.quantity AS profit
            FROM orders o
            JOIN games g ON g.id = o.game_id
            ORDER BY o.id DESC
            """
        ).fetchall()
        return {"items": [_row_to_dict(r) for r in rows]}
    finally:
        conn.close()


@router.post("/orders", dependencies=[Depends(require_admin)])
def create_order(payload: OrderCreate) -> dict:
    now = utc_now_iso()
    conn = get_connection()
    try:
        game = conn.execute("SELECT * FROM games WHERE id = ?", (payload.game_id,)).fetchone()
        if not game:
            raise HTTPException(status_code=404, detail="Không tìm thấy game.")

        if game["stock"] < payload.quantity:
            raise HTTPException(
                status_code=400,
                detail=f"Không đủ tồn kho (còn {game['stock']}, yêu cầu {payload.quantity}).",
            )

        sale_price = payload.sale_price if payload.sale_price is not None else game["price"]
        cost_price = game["import_price"]
        new_stock = game["stock"] - payload.quantity

        conn.execute(
            "UPDATE games SET stock = ?, updated_at = ? WHERE id = ?",
            (new_stock, now, payload.game_id),
        )
        cursor = conn.execute(
            """
            INSERT INTO orders (
                game_id, buyer_name, buyer_contact, quantity,
                sale_price, cost_price, note, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.game_id,
                payload.buyer_name.strip(),
                payload.buyer_contact,
                payload.quantity,
                sale_price,
                cost_price,
                payload.note,
                now,
            ),
        )
        conn.commit()

        row = conn.execute(
            """
            SELECT
                o.*,
                g.name AS game_name,
                g.condition AS game_condition,
                (o.sale_price - o.cost_price) * o.quantity AS profit
            FROM orders o
            JOIN games g ON g.id = o.game_id
            WHERE o.id = ?
            """,
            (cursor.lastrowid,),
        ).fetchone()
        return _row_to_dict(row)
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
                COUNT(*) AS total_orders,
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
