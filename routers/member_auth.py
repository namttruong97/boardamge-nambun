"""Member sessions: a logged-in member may see member prices.

Kept apart from the routers so both the inventory router (game listing) and the member
router (login) can use it without importing each other.
"""

from __future__ import annotations

import hashlib
import re
import secrets
import sqlite3
import time

from database import get_connection, utc_now_iso

MEMBER_TOKEN_HEADER = "X-Member-Token"
MEMBER_SESSION_TTL_SECONDS = 30 * 86400  # members stay logged in for 30 days
_MEMBER_CODE_RE = re.compile(r"^\d{6}$")


def normalize_member_code(raw: str) -> str:
    """No spaces: '05 4567' -> '054567'."""
    return "".join(raw.split())


def is_valid_member_code(code: str) -> bool:
    return bool(_MEMBER_CODE_RE.match(code))


def member_code_for(phone: str, birthday: str | None) -> str | None:
    """Shop rule: 2-digit day of birth + last 4 digits of the phone ('1990-07-05', '0901234567' -> '054567')."""
    if not birthday or len(phone) < 4:
        return None
    day = birthday[8:10]
    return f"{day}{phone[-4:]}" if day.isdigit() else None


def _ensure_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS member_sessions (
            token_hash TEXT PRIMARY KEY,
            customer_id INTEGER NOT NULL,
            expires_at REAL NOT NULL,
            created_at TEXT NOT NULL
        )
        """
    )


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def issue_member_token(customer_id: int) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with get_connection() as conn:
        _ensure_table(conn)
        conn.execute("DELETE FROM member_sessions WHERE expires_at <= ?", (now,))
        conn.execute(
            "INSERT INTO member_sessions (token_hash, customer_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
            (_hash(token), customer_id, now + MEMBER_SESSION_TTL_SECONDS, utc_now_iso()),
        )
    return token


def member_from_token(token: str | None) -> sqlite3.Row | None:
    """The customer behind a member token — only while the session is valid AND they are still a member."""
    if not token:
        return None
    now = time.time()
    with get_connection() as conn:
        _ensure_table(conn)
        row = conn.execute(
            """
            SELECT c.*, s.expires_at AS session_expires_at
            FROM member_sessions s JOIN customers c ON c.id = s.customer_id
            WHERE s.token_hash = ?
            """,
            (_hash(token),),
        ).fetchone()
        if not row or float(row["session_expires_at"]) <= now or not row["is_member"]:
            if row:
                conn.execute("DELETE FROM member_sessions WHERE token_hash = ?", (_hash(token),))
            return None
        return row


def revoke_member_token(token: str | None) -> None:
    if not token:
        return
    with get_connection() as conn:
        _ensure_table(conn)
        conn.execute("DELETE FROM member_sessions WHERE token_hash = ?", (_hash(token),))


def revoke_member_sessions(conn: sqlite3.Connection, customer_id: int) -> None:
    """Log a customer out everywhere (code changed, membership removed, customer deleted)."""
    _ensure_table(conn)
    conn.execute("DELETE FROM member_sessions WHERE customer_id = ?", (customer_id,))
