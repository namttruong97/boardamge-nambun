"""FastAPI web server for English-to-Vietnamese layout-preserving PDF translation."""

from __future__ import annotations

import hashlib
import os
import threading
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:  # load secrets (API keys, ADMIN_PASSCODE...) from .env before anything reads os.environ
    from dotenv import load_dotenv

    load_dotenv(Path(__file__).resolve().parent / ".env")
except ImportError:  # python-dotenv not installed: rely on real environment variables
    pass

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, Response
from fastapi.staticfiles import StaticFiles

from http_cache import HttpCacheMiddleware
from database import get_connection, init_db, normalize_text, unique_rule_slug, utc_now_iso
from routers import bgg, inventory, members, rules
from routers.inventory import client_ip, is_admin_authorization
from routers.rules import ensure_cover, rule_row_to_dict
from translator.pdf_pages import render_page_jpeg
from translator.pdf_processor import translate_pdf
from translator.providers import TranslationError, create_provider

BASE_DIR = Path(__file__).resolve().parent
UPLOADS_DIR = BASE_DIR / "uploads"
OUTPUTS_DIR = BASE_DIR / "outputs"
STATIC_DIR = BASE_DIR / "static"
FRONTEND_DIST_DIR = BASE_DIR / "frontend" / "dist"

UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)

MAX_FILE_SIZE_BYTES = 30 * 1024 * 1024  # 30 MB
# Each customer IP may start this many new AI translations per day (Vietnam time).
# Cache hits (a PDF already translated) are free; admins are exempt; failed jobs are refunded.
DAILY_UPLOADS_PER_IP = 1
_VN_TZ = timezone(timedelta(hours=7))


def _today_vn() -> str:
    return datetime.now(_VN_TZ).date().isoformat()


def _uploads_today(ip: str) -> int:
    conn = get_connection()
    try:
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM translation_uploads WHERE ip = ? AND day = ?",
            (ip, _today_vn()),
        ).fetchone()
        return int(row["n"])
    finally:
        conn.close()


def _record_upload(ip: str, job_id: str) -> None:
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO translation_uploads (ip, day, job_id, created_at) VALUES (?, ?, ?, ?)",
            (ip, _today_vn(), job_id, utc_now_iso()),
        )


def _refund_upload(job_id: str) -> None:
    with get_connection() as conn:
        conn.execute("DELETE FROM translation_uploads WHERE job_id = ?", (job_id,))


def _quota_exceeded_error() -> HTTPException:
    return HTTPException(
        status_code=429,
        detail=(
            f"Mỗi ngày bạn chỉ được tải lên {DAILY_UPLOADS_PER_IP} tệp PDF để dịch. "
            "Vui lòng quay lại vào ngày mai."
        ),
    )


@dataclass
class TranslationJob:
    job_id: str
    original_filename: str
    input_path: Path
    output_path: Path
    game_name: str = ""
    file_hash: str = ""
    provider_name: str = ""
    rule_id: int | None = None
    status: str = "queued"
    current_page: int = 0
    total_pages: int = 0
    message: str = "Đang chuẩn bị..."
    translated_segments: int = 0
    error: str | None = None
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)


JOBS: dict[str, TranslationJob] = {}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(
    title="Boardgame Nam Bún & PDF Translator",
    description="Dịch file PDF tiếng Anh sang tiếng Việt giữ nguyên layout và quản lý cửa hàng Boardgame Nam Bún.",
    version="1.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
# Always mounted (check_dir=False): `vite build` deletes and recreates dist/, so a dev-server
# reload that lands mid-build must not leave the hashed JS/CSS bundle unserved (404 → blank page).
app.mount(
    "/assets",
    StaticFiles(directory=str(FRONTEND_DIST_DIR / "assets"), check_dir=False),
    name="frontend-assets",
)
if (FRONTEND_DIST_DIR / "images").is_dir():
    app.mount(
        "/images",
        StaticFiles(directory=str(FRONTEND_DIST_DIR / "images")),
        name="frontend-images",
    )
if (FRONTEND_DIST_DIR / "audio").is_dir():
    app.mount(
        "/audio",
        StaticFiles(directory=str(FRONTEND_DIST_DIR / "audio")),
        name="frontend-audio",
    )

app.add_middleware(HttpCacheMiddleware)

app.include_router(inventory.router)
app.include_router(rules.router)
app.include_router(bgg.router)
app.include_router(members.router)


def _save_translated_rule(job: TranslationJob, page_count: int) -> int:
    resolved_name = job.game_name.strip() or Path(job.original_filename).stem
    norm_name = normalize_text(resolved_name)
    now = utc_now_iso()
    conn = get_connection()
    try:
        cursor = conn.execute(
            """
            INSERT INTO translated_rules (
                game_name, normalized_name, status, file_hash,
                original_filename, provider, input_path, output_path,
                page_count, created_at, reviewed_at, slug
            ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
            """,
            (
                resolved_name,
                norm_name,
                job.file_hash,
                job.original_filename,
                job.provider_name,
                str(job.input_path),
                str(job.output_path),
                page_count,
                now,
                unique_rule_slug(conn, resolved_name),
            ),
        )
        conn.commit()
        rule_id = int(cursor.lastrowid)
    finally:
        conn.close()
    ensure_cover(job.file_hash, str(job.input_path))  # best effort; also created lazily
    return rule_id


def _run_translation_job(
    job: TranslationJob,
    provider_name: str,
    api_key: str | None,
    model: str | None,
) -> None:
    try:
        with job.lock:
            job.status = "processing"
            job.message = "Đang khởi tạo bộ dịch..."

        provider = create_provider(
            provider_name,
            api_key=api_key,
            model=model,
            game_name=job.game_name,
        )

        def on_progress(curr: int, total: int, msg: str) -> None:
            with job.lock:
                job.current_page = curr
                job.total_pages = total
                job.message = msg

        stats = translate_pdf(
            input_path=job.input_path,
            output_path=job.output_path,
            provider=provider,
            source_lang="en",
            target_lang="vi",
            progress_callback=on_progress,
        )

        rule_id = _save_translated_rule(job, stats["page_count"])

        with job.lock:
            job.status = "done"
            job.rule_id = rule_id
            job.total_pages = stats["page_count"]
            job.current_page = stats["page_count"]
            job.translated_segments = stats["translated_segments"]
            job.message = f"Hoàn tất! Đã dịch {stats['translated_segments']} đoạn văn bản."
    except TranslationError as exc:
        _refund_upload(job.job_id)
        with job.lock:
            job.status = "error"
            job.error = str(exc)
            job.message = f"Lỗi dịch thuật: {exc}"
    except Exception as exc:
        _refund_upload(job.job_id)
        with job.lock:
            job.status = "error"
            job.error = str(exc)
            job.message = f"Lỗi xử lý PDF: {exc}"


def _serve_spa_or_fallback() -> HTMLResponse:
    dist_index = FRONTEND_DIST_DIR / "index.html"
    if dist_index.exists():
        # no-cache so browsers always pick up the newest hashed JS bundle after a rebuild
        return HTMLResponse(
            content=dist_index.read_text(encoding="utf-8"),
            headers={"Cache-Control": "no-cache"},
        )
    fallback_index = STATIC_DIR / "index.html"
    return HTMLResponse(content=fallback_index.read_text(encoding="utf-8"))


@app.get("/", response_class=HTMLResponse)
async def index() -> HTMLResponse:
    return _serve_spa_or_fallback()


@app.get("/admin", response_class=HTMLResponse)
async def admin_page() -> HTMLResponse:
    return _serve_spa_or_fallback()


@app.get("/rules", response_class=HTMLResponse)
async def rules_page() -> HTMLResponse:
    return _serve_spa_or_fallback()


@app.get("/favicon.png", include_in_schema=False)
@app.get("/favicon.ico", include_in_schema=False)
async def favicon() -> FileResponse:
    png_path = FRONTEND_DIST_DIR / "favicon.png"
    if png_path.exists():
        return FileResponse(path=str(png_path), media_type="image/png")
    svg_path = FRONTEND_DIST_DIR / "favicon.svg"
    if svg_path.exists():
        return FileResponse(path=str(svg_path), media_type="image/svg+xml")
    raise HTTPException(status_code=404, detail="Favicon not found")


@app.get("/favicon.svg", include_in_schema=False)
async def favicon_svg() -> FileResponse:
    svg_path = FRONTEND_DIST_DIR / "favicon.svg"
    if svg_path.exists():
        return FileResponse(path=str(svg_path), media_type="image/svg+xml")
    raise HTTPException(status_code=404, detail="Favicon not found")


def _resolve_translation_config() -> tuple[str, str | None, str | None]:
    """Resolve translation provider, API key, and model from the admin settings (DB), then env.

    Customers never choose: whatever the admin configured in "Cài đặt tiệm" is used for every job.
    """
    conn = get_connection()
    try:
        rows = conn.execute(
            "SELECT key, value FROM settings WHERE key IN "
            "('translation_provider', 'translation_api_key', 'translation_model')"
        ).fetchall()
        db_settings = {row["key"]: row["value"] for row in rows}
    finally:
        conn.close()

    resolved_provider = (
        db_settings.get("translation_provider", "").strip()
        or os.getenv("TRANSLATION_PROVIDER", "").strip()
    ).lower()

    if not resolved_provider:
        if db_settings.get("translation_api_key", "").strip():
            resolved_provider = "gemini"
        elif os.getenv("ANTHROPIC_API_KEY", "").strip():
            resolved_provider = "claude"
        elif os.getenv("GEMINI_API_KEY", "").strip():
            resolved_provider = "gemini"
        elif os.getenv("OPENAI_API_KEY", "").strip():
            resolved_provider = "openai"
        else:
            resolved_provider = "google"

    resolved_key = (
        db_settings.get("translation_api_key", "").strip()
        or (
            os.getenv("ANTHROPIC_API_KEY", "").strip()
            if resolved_provider in ("claude", "ai")
            else os.getenv("GEMINI_API_KEY", "").strip()
            if resolved_provider == "gemini"
            else os.getenv("OPENAI_API_KEY", "").strip()
            if resolved_provider == "openai"
            else ""
        )
    )
    resolved_model = (
        db_settings.get("translation_model", "").strip()
        or os.getenv("TRANSLATION_MODEL", "").strip()
    )
    return resolved_provider, (resolved_key or None), (resolved_model or None)


@app.post("/api/translate")
async def start_translation(
    request: Request,
    file: UploadFile = File(...),
    game_name: str = Form(""),
    authorization: str | None = Header(default=None),
) -> dict:
    is_admin = is_admin_authorization(authorization)
    ip = client_ip(request)

    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Vui lòng chọn file PDF hợp lệ (.pdf).")

    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="File PDF trống.")
    if len(content) > MAX_FILE_SIZE_BYTES:
        raise HTTPException(status_code=400, detail="File vượt quá giới hạn 30MB.")

    file_hash = hashlib.sha256(content).hexdigest()

    conn = get_connection()
    try:
        cached_rows = conn.execute(
            "SELECT * FROM translated_rules WHERE file_hash = ? ORDER BY id DESC",
            (file_hash,),
        ).fetchall()
    finally:
        conn.close()

    for cached_row in cached_rows:
        if Path(cached_row["output_path"]).exists():
            rule_id = int(cached_row["id"])
            return {
                "job_id": f"cached-{rule_id}",
                "cached": True,
                "rule_id": rule_id,
                # Uploading the very same file proves you hold the original, so unreviewed
                # translations come back with a file-hash access key in their URLs.
                "rule": rule_row_to_dict(cached_row, with_access_key=True),
            }

    # Provider / key / model always come from the admin settings; any client-sent values are ignored.
    resolved_provider, resolved_key, resolved_model = _resolve_translation_config()

    job_id = uuid.uuid4().hex[:12]
    if not is_admin:
        # No await between this check and the insert, so concurrent uploads can't both slip through.
        if _uploads_today(ip) >= DAILY_UPLOADS_PER_IP:
            raise _quota_exceeded_error()
        _record_upload(ip, job_id)
    input_path = UPLOADS_DIR / f"{job_id}.pdf"
    output_path = OUTPUTS_DIR / f"{job_id}_vi.pdf"
    input_path.write_bytes(content)

    job = TranslationJob(
        job_id=job_id,
        original_filename=file.filename,
        input_path=input_path,
        output_path=output_path,
        game_name=game_name,
        file_hash=file_hash,
        provider_name=resolved_provider,
    )
    JOBS[job_id] = job

    worker = threading.Thread(
        target=_run_translation_job,
        args=(job, resolved_provider, resolved_key, resolved_model),
        daemon=True,
    )
    worker.start()

    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
async def get_job_status(job_id: str) -> dict:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Không tìm thấy tác vụ dịch.")

    with job.lock:
        is_done = job.status == "done"
        return {
            "job_id": job.job_id,
            "status": job.status,
            "current_page": job.current_page,
            "total_pages": job.total_pages,
            "message": job.message,
            "translated_segments": job.translated_segments,
            "error": job.error,
            "rule_id": job.rule_id,
            "download_url": f"/api/download/{job.job_id}" if is_done else None,
            "preview_url": f"/api/preview/{job.job_id}" if is_done else None,
            "original_url": f"/api/original/{job.job_id}",
        }


@app.get("/api/download/{job_id}")
async def download_translated_pdf(job_id: str) -> FileResponse:
    job = JOBS.get(job_id)
    if not job or not job.output_path.exists():
        raise HTTPException(status_code=404, detail="File kết quả chưa sẵn sàng.")

    stem = Path(job.original_filename).stem
    download_name = f"{stem}_vi.pdf"
    return FileResponse(
        path=str(job.output_path),
        media_type="application/pdf",
        filename=download_name,
    )


@app.get("/api/preview/{job_id}")
async def preview_translated_pdf(job_id: str) -> FileResponse:
    job = JOBS.get(job_id)
    if not job or not job.output_path.exists():
        raise HTTPException(status_code=404, detail="File kết quả chưa sẵn sàng.")
    return FileResponse(
        path=str(job.output_path),
        media_type="application/pdf",
    )


@app.get("/api/preview/{job_id}/page/{page_number}")
async def preview_translated_page(job_id: str, page_number: int, w: int = 1400) -> Response:
    job = JOBS.get(job_id)
    if not job or not job.output_path.exists():
        raise HTTPException(status_code=404, detail="File kết quả chưa sẵn sàng.")
    data = render_page_jpeg(job.output_path, page_number, w)
    if data is None:
        raise HTTPException(status_code=404, detail="Không có trang này.")
    return Response(content=data, media_type="image/jpeg")


@app.get("/api/original/{job_id}")
async def preview_original_pdf(job_id: str) -> FileResponse:
    job = JOBS.get(job_id)
    if not job or not job.input_path.exists():
        raise HTTPException(status_code=404, detail="Không tìm thấy file gốc.")
    return FileResponse(
        path=str(job.input_path),
        media_type="application/pdf",
    )


if __name__ == "__main__":
    import uvicorn

    # Dev: auto-reload on. Production (VPS): set APP_RELOAD=0 or run uvicorn via systemd.
    uvicorn.run(
        "app:app",
        host=os.getenv("APP_HOST", "127.0.0.1"),
        port=int(os.getenv("APP_PORT", "4176")),
        reload=os.getenv("APP_RELOAD", "1") != "0",
        proxy_headers=False,  # client_ip() validates proxy headers itself
    )
