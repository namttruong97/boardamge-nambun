"""Extract a cover image (first picture on page 1) from a rulebook PDF."""

from __future__ import annotations

from pathlib import Path

import pymupdf

MAX_WIDTH_PX = 640


def _candidate_rects(page: pymupdf.Page) -> list[pymupdf.Rect]:
    """Image placements on the page in document order, minus icons and full-page backgrounds."""
    page_area = page.rect.get_area()
    rects: list[pymupdf.Rect] = []
    try:
        infos = page.get_image_info()
    except Exception:
        return rects
    for info in infos:
        r = pymupdf.Rect(info["bbox"]) & page.rect
        if r.is_empty:
            continue
        area = r.get_area()
        if area < page_area * 0.04 or area > page_area * 0.9:
            continue  # icons / full-page textures
        rects.append(r)
    return rects


def extract_cover(pdf_path: str | Path, out_path: str | Path) -> bool:
    """Save page 1's first picture as a JPEG. Falls back to rendering page 1. Returns success."""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        doc = pymupdf.open(str(pdf_path))
    except Exception:
        return False
    try:
        if len(doc) == 0:
            return False
        page = doc[0]
        rects = _candidate_rects(page)
        clip = rects[0] if rects else page.rect
        zoom = min(3.0, MAX_WIDTH_PX / max(clip.width, 1.0))
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), clip=clip, alpha=False)
        pix.save(str(out_path), jpg_quality=85)
        return True
    except Exception:
        return False
    finally:
        doc.close()
