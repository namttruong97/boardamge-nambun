"""Translated rules search, preview/download, and admin moderation router."""

from __future__ import annotations

import difflib
import hmac
import os
import sqlite3
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from database import BASE_DIR, get_connection, normalize_text, unique_rule_slug, utc_now_iso
from routers.inventory import is_admin_authorization, require_admin
import pymupdf
from translator.cover import extract_cover
from translator.pdf_pages import render_page_jpeg

COVERS_DIR = BASE_DIR / "covers"
# Regenerable files (rendered pages, cover thumbnails): safe to delete, never synced.
CACHE_DIR = BASE_DIR / "cache"
COVER_THUMB_WIDTH = 480  # rule cards show covers ~260-350 px wide
PAGE_WIDTHS = (600, 900, 1200, 1400, 1800)  # page images are rendered (and cached) at these widths only

router = APIRouter(prefix="/api", tags=["rules"])


def rule_row_to_dict(row: sqlite3.Row, with_access_key: bool = False) -> dict:
    """Convert a translated_rules row into public API dictionary.

    ``with_access_key``: for someone who just uploaded this exact PDF — unreviewed rulebooks then
    get ``?key=<file hash>`` URLs, which only the holder of the original file can know.
    """
    rule_id = row["id"]
    slug = row["slug"] if "slug" in row.keys() and row["slug"] else str(rule_id)
    key = f"?key={row['file_hash']}" if with_access_key and row["status"] != "approved" else ""
    return {
        "id": rule_id,
        "slug": slug,
        "game_name": row["game_name"],
        "status": row["status"],
        "file_hash": row["file_hash"],
        "original_filename": row["original_filename"],
        "provider": row["provider"],
        "translator": row["translator"] if "translator" in row.keys() else "",
        "page_count": row["page_count"],
        "created_at": row["created_at"],
        "reviewed_at": row["reviewed_at"],
        "preview_url": f"/api/rules/{slug}/preview{key}",
        "download_url": f"/api/rules/{slug}/download{key}",
        "cover_url": f"/api/rules/{slug}/cover{key}",
    }


def ensure_cover(file_hash: str, *pdf_candidates: str) -> Path | None:
    """Return the cached cover JPEG for a file hash, creating it from the first usable PDF."""
    target = COVERS_DIR / f"{file_hash[:32]}.jpg"
    if target.exists():
        return target
    for pdf in pdf_candidates:
        if pdf and Path(pdf).exists() and extract_cover(pdf, target):
            return target
    return None


class RulePatch(BaseModel):
    game_name: str | None = None
    status: Literal["approved", "rejected"] | None = None


def _fuzzy_score(norm_query: str, norm_target: str) -> float:
    if not norm_query:
        return 1.0
    if not norm_target:
        return 0.0
    if norm_query == norm_target:
        return 1.0
    if norm_target.startswith(norm_query):
        return 0.95
    if norm_query in norm_target:
        return 0.85

    q_tokens = norm_query.split()
    t_tokens = norm_target.split()
    if q_tokens and t_tokens:
        per_token = []
        for qt in q_tokens:
            best = max(
                (0.9 if qt in tt else difflib.SequenceMatcher(None, qt, tt).ratio() for tt in t_tokens),
                default=0.0,
            )
            per_token.append(best)
        # Every word in the query must reasonably match a word in the target.
        if min(per_token) >= 0.68:
            return sum(per_token) / len(per_token) * 0.85

    full_ratio = difflib.SequenceMatcher(None, norm_query, norm_target).ratio()
    return full_ratio if full_ratio >= 0.72 else 0.0


@router.get("/rules/search")
def search_rules(q: str = Query(default="")) -> dict:
    conn = get_connection()
    try:
        rows = conn.execute(
            "SELECT * FROM translated_rules WHERE status = 'approved' ORDER BY id DESC"
        ).fetchall()

        norm_q = normalize_text(q)
        if not norm_q:
            return {"items": [rule_row_to_dict(r) for r in rows]}

        scored: list[tuple[float, sqlite3.Row]] = []
        for row in rows:
            norm_name = row["normalized_name"] or normalize_text(row["game_name"])
            norm_file = normalize_text(Path(row["original_filename"]).stem)
            score = max(_fuzzy_score(norm_q, norm_name), _fuzzy_score(norm_q, norm_file) * 0.95)
            if score >= 0.65:
                scored.append((score, row))

        scored.sort(key=lambda item: (item[0], item[1]["id"]), reverse=True)
        return {"items": [rule_row_to_dict(row) for _, row in scored]}
    finally:
        conn.close()


def _get_visible_rule(slug: str, authorization: str | None, key: str | None = None) -> sqlite3.Row:
    """A rulebook the caller may see: approved ones for everybody, any status for the admin
    or for whoever presents the file hash of the original PDF as ``key``.

    Unreviewed (pending / rejected) translations answer 404 to the public, exactly like a
    missing id, so they cannot be found by counting ids.
    """
    conn = get_connection()
    try:
        row = conn.execute("SELECT * FROM translated_rules WHERE slug = ?", (slug,)).fetchone()
    finally:
        conn.close()
    allowed = row is not None and (
        row["status"] == "approved"
        or bool(key and hmac.compare_digest(key, row["file_hash"]))
        or is_admin_authorization(authorization)
    )
    if not allowed:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản dịch luật chơi.")
    return row


def _write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def _cover_thumbnail(cover: Path, file_hash: str) -> Path:
    """Small JPEG of the cover for the rule cards (the full cover is ~5x bigger)."""
    target = CACHE_DIR / "covers" / f"{file_hash[:32]}_w{COVER_THUMB_WIDTH}.jpg"
    if target.exists():
        return target
    try:
        pix = pymupdf.Pixmap(str(cover))
        if pix.width <= COVER_THUMB_WIDTH:
            return cover
        height = max(1, round(pix.height * COVER_THUMB_WIDTH / pix.width))
        small = pymupdf.Pixmap(pix, COVER_THUMB_WIDTH, height, None)
        _write_atomic(target, small.tobytes("jpg", jpg_quality=78))
        return target
    except Exception:
        return cover  # thumbnails are an optimisation; the full cover always works


def _cache_header(row: sqlite3.Row, max_age: int) -> str:
    # Unreviewed rulebooks are only ever served to the admin: never let a shared cache keep them.
    return f"public, max-age={max_age}" if row["status"] == "approved" else "private, no-store"


def _get_rule_output_path(
    slug: str, authorization: str | None = None, key: str | None = None
) -> tuple[sqlite3.Row, Path]:
    row = _get_visible_rule(slug, authorization, key)
    output_path = Path(row["output_path"])
    if not output_path.exists():
        # Fallback for DB rows migrated from another machine (e.g. macOS -> Linux).
        candidate = BASE_DIR / "outputs" / output_path.name
        if candidate.exists():
            output_path = candidate
        else:
            raise HTTPException(status_code=404, detail="File PDF bản dịch không tồn tại trên hệ thống.")
    return row, output_path


@router.get("/rules/{slug}/preview")
def preview_rule(
    slug: str, key: str | None = Query(default=None), authorization: str | None = Header(default=None)
) -> FileResponse:
    row, output_path = _get_rule_output_path(slug, authorization, key)
    return FileResponse(
        path=str(output_path),
        media_type="application/pdf",
        headers={"Cache-Control": _cache_header(row, 86400)},
    )


@router.get("/rules/{slug}/page/{page_number}")
def rule_page_image(
    slug: str,
    page_number: int,
    w: int = Query(default=1400),
    key: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
) -> Response:
    """One translated page as a JPEG, for phones where iframes cannot scroll PDFs.

    Rendered once per (rulebook, page, width) and kept on disk; later requests are a file read.
    """
    row, output_path = _get_rule_output_path(slug, authorization, key)
    width = next((x for x in PAGE_WIDTHS if x >= w), PAGE_WIDTHS[-1])
    cached = CACHE_DIR / "pages" / f"{row['file_hash'][:32]}_p{page_number}_w{width}.jpg"
    if not cached.exists():
        data = render_page_jpeg(output_path, page_number, width)
        if data is None:
            raise HTTPException(status_code=404, detail="Không có trang này.")
        _write_atomic(cached, data)
    return FileResponse(
        path=str(cached),
        media_type="image/jpeg",
        headers={"Cache-Control": _cache_header(row, 86400)},
    )


@router.get("/rules/{slug}/cover")
def rule_cover(
    slug: str, key: str | None = Query(default=None), authorization: str | None = Header(default=None)
) -> FileResponse:
    row = _get_visible_rule(slug, authorization, key)
    cover = ensure_cover(row["file_hash"], row["input_path"], row["output_path"])
    if not cover:
        raise HTTPException(status_code=404, detail="Không có ảnh bìa.")
    return FileResponse(
        path=str(_cover_thumbnail(cover, row["file_hash"])),
        media_type="image/jpeg",
        headers={"Cache-Control": _cache_header(row, 86400)},
    )


@router.get("/rules/{slug}/download")
def download_rule(
    slug: str, key: str | None = Query(default=None), authorization: str | None = Header(default=None)
) -> FileResponse:
    row, output_path = _get_rule_output_path(slug, authorization, key)
    stem = Path(row["original_filename"]).stem
    return FileResponse(
        path=str(output_path),
        media_type="application/pdf",
        filename=f"{stem}_vi.pdf",
        headers={"Cache-Control": _cache_header(row, 86400)},
    )


@router.get("/admin/rules", dependencies=[Depends(require_admin)])
def list_admin_rules(status: str = Query(default="all")) -> dict:
    conn = get_connection()
    try:
        if status in ("pending", "approved", "rejected"):
            rows = conn.execute(
                "SELECT * FROM translated_rules WHERE status = ? ORDER BY id DESC",
                (status,),
            ).fetchall()
        elif status in ("all", ""):
            rows = conn.execute(
                "SELECT * FROM translated_rules ORDER BY id DESC"
            ).fetchall()
        else:
            raise HTTPException(status_code=400, detail="Trạng thái không hợp lệ.")
        return {"items": [rule_row_to_dict(r) for r in rows]}
    finally:
        conn.close()


@router.patch("/admin/rules/{rule_id}", dependencies=[Depends(require_admin)])
def update_admin_rule(rule_id: int, payload: RulePatch) -> dict:
    conn = get_connection()
    try:
        existing = conn.execute(
            "SELECT * FROM translated_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Không tìm thấy bản dịch luật chơi.")

        updates: dict[str, object] = {}
        if payload.game_name is not None:
            cleaned = payload.game_name.strip()
            if not cleaned:
                raise HTTPException(status_code=400, detail="Tên game không được để trống.")
            updates["game_name"] = cleaned
            updates["normalized_name"] = normalize_text(cleaned)
            if existing["status"] != "approved":
                # Not public yet, so the URL can still follow the (corrected) name. Once approved
                # the slug stays fixed so shared links keep working.
                updates["slug"] = unique_rule_slug(conn, cleaned, exclude_id=rule_id)

        if payload.status is not None:
            updates["status"] = payload.status
            updates["reviewed_at"] = utc_now_iso()
            if payload.status == "approved" and existing["input_path"]:
                # Cache cover before removing the uploaded PDF to save disk space.
                ensure_cover(existing["file_hash"], existing["input_path"], existing["output_path"])
                Path(existing["input_path"]).unlink(missing_ok=True)
                updates["input_path"] = ""

        if updates:
            set_clause = ", ".join(f"{col} = ?" for col in updates)
            values = list(updates.values()) + [rule_id]
            conn.execute(f"UPDATE translated_rules SET {set_clause} WHERE id = ?", values)
            conn.commit()

        row = conn.execute(
            "SELECT * FROM translated_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        return rule_row_to_dict(row)
    finally:
        conn.close()


@router.delete("/admin/rules/{rule_id}", dependencies=[Depends(require_admin)])
def delete_admin_rule(rule_id: int) -> dict:
    conn = get_connection()
    try:
        existing = conn.execute(
            "SELECT * FROM translated_rules WHERE id = ?", (rule_id,)
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Không tìm thấy bản dịch luật chơi.")

        for path_col in ("output_path", "input_path"):
            raw_path = existing[path_col]
            if raw_path:
                Path(raw_path).unlink(missing_ok=True)

        conn.execute("DELETE FROM translated_rules WHERE id = ?", (rule_id,))
        conn.commit()
        return {"ok": True, "id": rule_id}
    finally:
        conn.close()
