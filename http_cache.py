"""HTTP caching for the whole app (one ASGI middleware).

Policy, by what is being served:

* ``/assets/*``  Vite build output; file names carry a content hash, so they never change:
  ``public, max-age=1 year, immutable`` (a new deploy simply references new file names).
* ``/images``, ``/audio``, favicons: ``public, max-age=7 days`` + ETag revalidation.
* JSON under ``/api``: ``no-cache`` + an ETag computed from the body, so an unchanged
  ``/api/games`` answers ``304 Not Modified`` (a few hundred bytes) instead of ~300 KB.
  Responses for a logged-in admin or member are ``private`` and ``Vary`` on those headers,
  so a shared cache never hands one person's prices to another.
* Login / captcha / session endpoints: ``no-store``.
* Anything that already set ``Cache-Control`` (e.g. rulebook PDFs and images) keeps it.

Any 200 response carrying an ETag that matches the request's ``If-None-Match`` becomes a 304.
Caddy (``encode gzip zstd``) may tag ETags with an encoding suffix, which is ignored here.
"""

from __future__ import annotations

import hashlib
import re

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

YEAR = 31_536_000
WEEK = 604_800

_NO_STORE_PATHS = re.compile(
    r"^/api/(member/|admin/(challenge|verify|session|logout)$)"
)
_ENCODING_SUFFIX = re.compile(r"-(gzip|zstd|br|deflate)$")
# Headers a 304 may carry (RFC 9110 §15.4.5).
_KEEP_ON_304 = {b"etag", b"cache-control", b"vary", b"last-modified", b"expires", b"content-location", b"date"}


def _normalize_etag(tag: str) -> str:
    tag = tag.strip()
    if tag.startswith("W/"):
        tag = tag[2:]
    return _ENCODING_SUFFIX.sub("", tag.strip('"'))


def etag_matches(if_none_match: str | None, etag: str | None) -> bool:
    if not if_none_match or not etag:
        return False
    if if_none_match.strip() == "*":
        return True
    wanted = _normalize_etag(etag)
    return any(_normalize_etag(part) == wanted for part in if_none_match.split(","))


def default_policy(path: str, personal: bool) -> str | None:
    if path.startswith("/assets/"):
        return f"public, max-age={YEAR}, immutable"
    if path.startswith(("/images/", "/audio/")) or path.startswith("/favicon"):
        return f"public, max-age={WEEK}"
    if path.startswith("/static/"):
        return "public, max-age=86400"
    if _NO_STORE_PATHS.match(path):
        return "no-store"
    if path.startswith("/api/"):
        return "private, no-cache" if personal else "no-cache"
    return None


class HttpCacheMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] not in ("GET", "HEAD"):
            await self.app(scope, receive, send)
            return

        path: str = scope["path"]
        req = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]}
        if_none_match = req.get("if-none-match")
        personal = "authorization" in req or "x-member-token" in req

        start: Message | None = None
        chunks: list[bytes] = []
        mode = "pass"  # pass | buffer | done

        async def send_not_modified(headers: MutableHeaders) -> None:
            raw = [(k, v) for k, v in headers.raw if k.lower() in _KEEP_ON_304]
            await send({"type": "http.response.start", "status": 304, "headers": raw})
            await send({"type": "http.response.body", "body": b"", "more_body": False})

        async def wrapped(message: Message) -> None:
            nonlocal start, mode
            if message["type"] == "http.response.start":
                message["headers"] = list(message.get("headers", []))
                headers = MutableHeaders(raw=message["headers"])
                status = message["status"]
                if status == 200 and "cache-control" not in headers:
                    policy = default_policy(path, personal)
                    if policy:
                        headers["cache-control"] = policy
                if path.startswith("/api/"):
                    headers.add_vary_header("Authorization")
                    headers.add_vary_header("X-Member-Token")
                cacheable = status == 200 and "no-store" not in headers.get("cache-control", "")
                if cacheable and "etag" in headers:
                    if etag_matches(if_none_match, headers["etag"]):
                        mode = "done"
                        await send_not_modified(headers)
                        return
                elif (
                    cacheable
                    and scope["method"] == "GET"
                    and path.startswith("/api/")
                    and headers.get("content-type", "").startswith("application/json")
                ):
                    mode = "buffer"  # hash the (small) JSON body to make its ETag
                    start = message
                    return
                await send(message)
                return

            # http.response.body
            if mode == "done":
                return
            if mode == "buffer":
                chunks.append(message.get("body", b""))
                if message.get("more_body", False):
                    return
                body = b"".join(chunks)
                assert start is not None
                headers = MutableHeaders(raw=start["headers"])
                headers["etag"] = f'"{hashlib.sha1(body).hexdigest()[:20]}"'
                if etag_matches(if_none_match, headers["etag"]):
                    await send_not_modified(headers)
                else:
                    await send(start)
                    await send({"type": "http.response.body", "body": body, "more_body": False})
                return
            await send(message)

        await self.app(scope, receive, wrapped)
