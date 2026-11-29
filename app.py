"""FastAPI web server for English-to-Vietnamese layout-preserving PDF translation."""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from translator.pdf_processor import translate_pdf
from translator.providers import TranslationError, create_provider

BASE_DIR = Path(__file__).resolve().parent
UPLOADS_DIR = BASE_DIR / "uploads"
OUTPUTS_DIR = BASE_DIR / "outputs"
STATIC_DIR = BASE_DIR / "static"

UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)

MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024  # 50 MB


@dataclass
class TranslationJob:
    job_id: str
    original_filename: str
    input_path: Path
    output_path: Path
    status: str = "queued"
    current_page: int = 0
    total_pages: int = 0
    message: str = "Đang chuẩn bị..."
    translated_segments: int = 0
    error: str | None = None
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)


JOBS: dict[str, TranslationJob] = {}

app = FastAPI(
    title="PDF English → Vietnamese Layout Translator",
    description="Dịch file PDF tiếng Anh sang tiếng Việt giữ nguyên layout và màu sắc.",
    version="1.0.0",
)

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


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

        provider = create_provider(provider_name, api_key=api_key, model=model)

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

        with job.lock:
            job.status = "done"
            job.total_pages = stats["page_count"]
            job.current_page = stats["page_count"]
            job.translated_segments = stats["translated_segments"]
            job.message = f"Hoàn tất! Đã dịch {stats['translated_segments']} đoạn văn bản."
    except TranslationError as exc:
        with job.lock:
            job.status = "error"
            job.error = str(exc)
            job.message = f"Lỗi dịch thuật: {exc}"
    except Exception as exc:
        with job.lock:
            job.status = "error"
            job.error = str(exc)
            job.message = f"Lỗi xử lý PDF: {exc}"


@app.get("/", response_class=HTMLResponse)
async def index() -> HTMLResponse:
    index_file = STATIC_DIR / "index.html"
    return HTMLResponse(content=index_file.read_text(encoding="utf-8"))


@app.post("/api/translate")
async def start_translation(
    file: UploadFile = File(...),
    provider: str = Form("google"),
    api_key: str = Form(""),
    model: str = Form(""),
) -> dict:
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Vui lòng chọn file PDF hợp lệ (.pdf).")

    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="File PDF trống.")
    if len(content) > MAX_FILE_SIZE_BYTES:
        raise HTTPException(status_code=400, detail="File vượt quá giới hạn 50MB.")

    job_id = uuid.uuid4().hex[:12]
    input_path = UPLOADS_DIR / f"{job_id}.pdf"
    output_path = OUTPUTS_DIR / f"{job_id}_vi.pdf"
    input_path.write_bytes(content)

    job = TranslationJob(
        job_id=job_id,
        original_filename=file.filename,
        input_path=input_path,
        output_path=output_path,
    )
    JOBS[job_id] = job

    worker = threading.Thread(
        target=_run_translation_job,
        args=(job, provider, api_key or None, model or None),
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

    uvicorn.run("app:app", host="0.0.0.0", port=8000, reload=True)
