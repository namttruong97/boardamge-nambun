"""Translated rules search, preview/download, and admin moderation router."""

from __future__ import annotations

import difflib
import sqlite3
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from database import BASE_DIR, get_connection, normalize_text, utc_now_iso
from routers.inventory import require_admin
from translator.cover import extract_cover
from translator.pdf_pages import render_page_jpeg

COVERS_DIR = BASE_DIR / "covers"

router = APIRouter(prefix="/api", tags=["rules"])


def rule_row_to_dict(row: sqlite3.Row) -> dict:
    """Convert a translated_rules row into public API dictionary."""
    rule_id = row["id"]
    return {
        "id": rule_id,
        "game_name": row["game_name"],
        "status": row["status"],
        "file_hash": row["file_hash"],
        "original_filename": row["original_filename"],
        "provider": row["provider"],
        "translator": row["translator"] if "translator" in row.keys() else "",
        "page_count": row["page_count"],
        "created_at": row["created_at"],
        "reviewed_at": row["reviewed_at"],
        "preview_url": f"/api/rules/{rule_id}/preview",
        "download_url": f"/api/rules/{rule_id}/download",
        "cover_url": f"/api/rules/{rule_id}/cover",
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


def _get_rule_output_path(rule_id: int) -> tuple[sqlite3.Row, Path]:
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT * FROM translated_rules WHERE id = ?", (rule_id,)
        ).fetchone()
    finally:
        conn.close()

    if not row:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản dịch luật chơi.")
    output_path = Path(row["output_path"])
    if not output_path.exists():
        # Fallback for DB rows migrated from another machine (e.g. macOS -> Linux).
        candidate = BASE_DIR / "outputs" / output_path.name
        if candidate.exists():
            output_path = candidate
        else:
            raise HTTPException(status_code=404, detail="File PDF bản dịch không tồn tại trên hệ thống.")
    return row, output_path


@router.get("/rules/{rule_id}/preview")
def preview_rule(rule_id: int) -> FileResponse:
    _, output_path = _get_rule_output_path(rule_id)
    return FileResponse(path=str(output_path), media_type="application/pdf")


@router.get("/rules/{rule_id}/page/{page_number}")
def rule_page_image(rule_id: int, page_number: int, w: int = Query(default=1400)) -> Response:
    """One translated page as a JPEG, for phones where iframes cannot scroll PDFs."""
    _, output_path = _get_rule_output_path(rule_id)
    data = render_page_jpeg(output_path, page_number, w)
    if data is None:
        raise HTTPException(status_code=404, detail="Không có trang này.")
    return Response(
        content=data,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=3600"},
    )


@router.get("/rules/{rule_id}/cover")
def rule_cover(rule_id: int) -> FileResponse:
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT * FROM translated_rules WHERE id = ?", (rule_id,)
        ).fetchone()
    finally:
        conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản dịch luật chơi.")
    cover = ensure_cover(row["file_hash"], row["input_path"], row["output_path"])
    if not cover:
        raise HTTPException(status_code=404, detail="Không có ảnh bìa.")
    return FileResponse(
        path=str(cover),
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/rules/{rule_id}/download")
def download_rule(rule_id: int) -> FileResponse:
    row, output_path = _get_rule_output_path(rule_id)
    stem = Path(row["original_filename"]).stem
    return FileResponse(
        path=str(output_path),
        media_type="application/pdf",
        filename=f"{stem}_vi.pdf",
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
