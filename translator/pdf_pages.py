"""Render single PDF pages to JPEG (used by the mobile viewer, where iframes can't scroll PDFs)."""

from __future__ import annotations

from pathlib import Path

import pymupdf

MAX_RENDER_WIDTH_PX = 1800


def render_page_jpeg(pdf_path: str | Path, page_number: int, width_px: int = 1400) -> bytes | None:
    """Render 1-based ``page_number`` to JPEG bytes at ``width_px`` wide. None if out of range."""
    width_px = max(300, min(int(width_px), MAX_RENDER_WIDTH_PX))
    doc = pymupdf.open(str(pdf_path))
    try:
        if page_number < 1 or page_number > len(doc):
            return None
        page = doc[page_number - 1]
        zoom = width_px / max(page.rect.width, 1.0)
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
        return pix.tobytes("jpg", jpg_quality=82)
    finally:
        doc.close()
