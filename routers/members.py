"""Member login (member code + captcha) and the logged-in member's profile."""

from __future__ import annotations

import hmac
import time

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel

from database import get_connection
from routers.inventory import (
    _CHALLENGES,
    _LOCKED_UNTIL,
    _FAILED_ATTEMPTS,
    _record_failed_attempt,
    client_ip,
    customer_display_name,
    get_admin_challenge,
)
from routers.member_auth import (
    issue_member_token,
    member_from_token,
    normalize_member_code,
    revoke_member_token,
)

router = APIRouter(prefix="/api/member", tags=["member"])


class MemberVerify(BaseModel):
    code: str = ""
    nonce: str = ""
    captcha: str = ""


def _profile(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "display_name": customer_display_name(row["name"], row["phone"]),
        "member_since": row["member_since"],
    }


@router.get("/challenge")
def member_challenge() -> dict:
    return get_admin_challenge()  # same captcha store and expiry as the admin login


@router.post("/verify")
def member_verify(payload: MemberVerify, request: Request) -> dict:
    now = time.time()
    lock_key = f"member:{client_ip(request)}"  # separate counter from the admin login
    locked_until = _LOCKED_UNTIL.get(lock_key, 0.0)
    if locked_until > now:
        remaining = max(1, int(locked_until - now))
        raise HTTPException(status_code=429, detail=f"Nhập sai quá nhiều lần. Vui lòng thử lại sau {remaining} giây.")

    if not payload.nonce or not payload.captcha:
        raise HTTPException(status_code=400, detail="Vui lòng nhập đầy đủ mã xác nhận CAPTCHA.")
    challenge = _CHALLENGES.pop(payload.nonce, None)
    if not challenge or challenge[1] <= now:
        raise HTTPException(status_code=401, detail="Phiên xác thực hết hạn, vui lòng thử lại.")
    if not hmac.compare_digest(payload.captcha.strip().upper(), challenge[0]):
        _record_failed_attempt(lock_key)
        raise HTTPException(status_code=401, detail="Mã xác nhận CAPTCHA không đúng.")

    code = normalize_member_code(payload.code)
    row = None
    if code:
        with get_connection() as conn:
            row = conn.execute(
                "SELECT * FROM customers WHERE member_code = ? AND is_member = 1", (code,)
            ).fetchone()
    if row is None:
        _record_failed_attempt(lock_key)
        raise HTTPException(status_code=401, detail="Mã hội viên không đúng hoặc đã hết hiệu lực.")

    _FAILED_ATTEMPTS.pop(lock_key, None)
    _LOCKED_UNTIL.pop(lock_key, None)
    return {"ok": True, "token": issue_member_token(row["id"]), "member": _profile(row)}


@router.get("/me")
def member_me(x_member_token: str | None = Header(default=None)) -> dict:
    row = member_from_token(x_member_token)
    if row is None:
        raise HTTPException(status_code=401, detail="Phiên hội viên không hợp lệ hoặc đã hết hạn.")
    return {"ok": True, "member": _profile(row)}


@router.post("/logout")
def member_logout(x_member_token: str | None = Header(default=None)) -> dict:
    revoke_member_token(x_member_token)
    return {"ok": True}
