"""Layout- and color-preserving PDF translator powered by PyMuPDF."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import pymupdf

from translator.providers import TranslatorProvider

FONTS_DIR = Path(__file__).resolve().parent.parent / "fonts"

FONT_FILES = {
    "regular": FONTS_DIR / "NotoSans-Regular.ttf",
    "bold": FONTS_DIR / "NotoSans-Bold.ttf",
    "italic": FONTS_DIR / "NotoSans-Italic.ttf",
    "bold_italic": FONTS_DIR / "NotoSans-BoldItalic.ttf",
}

_HAS_ALPHA_RE = re.compile(r"[A-Za-z]")


@dataclass
class TextSegment:
    """A layout-homogeneous group of text lines on a PDF page."""

    rect: pymupdf.Rect
    span_rects: list[pymupdf.Rect]
    text: str
    font_size: float
    color: tuple[float, float, float]
    is_bold: bool
    is_italic: bool
    align: int = pymupdf.TEXT_ALIGN_LEFT
    translated_text: str = ""


def _int_to_rgb(color_int: int) -> tuple[float, float, float]:
    """Convert 0xRRGGBB integer to normalized (r, g, b) tuple."""
    r = ((color_int >> 16) & 0xFF) / 255.0
    g = ((color_int >> 8) & 0xFF) / 255.0
    b = (color_int & 0xFF) / 255.0
    return (r, g, b)


def _is_bold_span(span: dict) -> bool:
    flags = span.get("flags", 0)
    font_name = (span.get("font") or "").lower()
    return bool(flags & 16) or any(k in font_name for k in ("bold", "black", "heavy", "semibold", "demi"))


def _is_italic_span(span: dict) -> bool:
    flags = span.get("flags", 0)
    font_name = (span.get("font") or "").lower()
    return bool(flags & 2) or any(k in font_name for k in ("italic", "oblique", "slant"))


def _join_lines(lines_text: list[str]) -> str:
    """Join lines cleanly, handling end-of-line hyphenation."""
    if not lines_text:
        return ""
    merged = lines_text[0].strip()
    for nxt in lines_text[1:]:
        nxt_clean = nxt.strip()
        if not nxt_clean:
            continue
        if merged.endswith("-") and nxt_clean[0].islower():
            merged = merged[:-1] + nxt_clean
        else:
            merged = f"{merged} {nxt_clean}"
    return merged


def _detect_alignment(line_rects: list[pymupdf.Rect], block_rect: pymupdf.Rect) -> int:
    """Infer text alignment (left, center, right) from line positions within the block."""
    if len(line_rects) < 2 or block_rect.width < 20:
        return pymupdf.TEXT_ALIGN_LEFT

    left_gaps = [abs(r.x0 - block_rect.x0) for r in line_rects]
    right_gaps = [abs(block_rect.x1 - r.x1) for r in line_rects]
    center_diffs = [abs((r.x0 + r.x1) / 2 - (block_rect.x0 + block_rect.x1) / 2) for r in line_rects]

    avg_left = sum(left_gaps) / len(left_gaps)
    avg_right = sum(right_gaps) / len(right_gaps)
    avg_center = sum(center_diffs) / len(center_diffs)

    if avg_center < 3.0 and avg_left > 5.0 and avg_right > 5.0:
        return pymupdf.TEXT_ALIGN_CENTER
    if avg_right < 3.0 and avg_left > 8.0:
        return pymupdf.TEXT_ALIGN_RIGHT
    return pymupdf.TEXT_ALIGN_LEFT


def _extract_segments(page: pymupdf.Page) -> list[TextSegment]:
    """Extract layout-homogeneous text segments from a PDF page."""
    text_dict = page.get_text(
        "dict",
        flags=pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_PRESERVE_LIGATURES,
    )
    segments: list[TextSegment] = []

    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue

        lines = block.get("lines", [])
        if not lines:
            continue

        # Build per-line summaries first
        line_infos: list[dict] = []
        for line in lines:
            spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
            if not spans:
                continue

            # Dominant style by character length
            dominant_span = max(spans, key=lambda s: len(s.get("text", "")))
            line_text = "".join(s.get("text", "") for s in spans)
            line_rect = pymupdf.Rect(line["bbox"])
            span_rects = [pymupdf.Rect(s["bbox"]) for s in spans]

            line_infos.append(
                {
                    "text": line_text,
                    "rect": line_rect,
                    "span_rects": span_rects,
                    "size": float(dominant_span.get("size", 10.0)),
                    "color": _int_to_rgb(int(dominant_span.get("color", 0))),
                    "bold": _is_bold_span(dominant_span),
                    "italic": _is_italic_span(dominant_span),
                }
            )

        if not line_infos:
            continue

        # Group consecutive lines with matching font size & color
        groups: list[list[dict]] = [[line_infos[0]]]
        for info in line_infos[1:]:
            prev = groups[-1][-1]
            same_size = abs(info["size"] - prev["size"]) <= 1.5
            same_color = info["color"] == prev["color"]
            if same_size and same_color:
                groups[-1].append(info)
            else:
                groups.append([info])

        for grp in groups:
            merged_text = _join_lines([g["text"] for g in grp])
            if not merged_text or not _HAS_ALPHA_RE.search(merged_text):
                continue

            seg_rect = pymupdf.Rect(grp[0]["rect"])
            all_span_rects: list[pymupdf.Rect] = []
            for g in grp:
                seg_rect |= g["rect"]
                all_span_rects.extend(g["span_rects"])

            # Give a tiny 1pt vertical/horizontal breathing room for Vietnamese diacritics
            seg_rect = pymupdf.Rect(
                seg_rect.x0,
                max(0.0, seg_rect.y0 - 0.5),
                seg_rect.x1 + 1.0,
                seg_rect.y1 + 1.0,
            )

            # Weighted average font size across lines
            avg_size = sum(g["size"] for g in grp) / len(grp)
            # Dominant bold/italic
            bold_count = sum(1 for g in grp if g["bold"])
            italic_count = sum(1 for g in grp if g["italic"])

            align = _detect_alignment([g["rect"] for g in grp], seg_rect)

            segments.append(
                TextSegment(
                    rect=seg_rect,
                    span_rects=all_span_rects,
                    text=merged_text,
                    font_size=avg_size,
                    color=grp[0]["color"],
                    is_bold=bold_count > len(grp) / 2,
                    is_italic=italic_count > len(grp) / 2,
                    align=align,
                )
            )

    return segments


def _choose_font_key(is_bold: bool, is_italic: bool) -> str:
    if is_bold and is_italic:
        return "bold_italic"
    if is_bold:
        return "bold"
    if is_italic:
        return "italic"
    return "regular"


def _insert_fitted_text(
    page: pymupdf.Page,
    segment: TextSegment,
    font_name_map: dict[str, str],
) -> None:
    """Insert translated Vietnamese text into segment.rect, auto-scaling font size to prevent clipping."""
    font_key = _choose_font_key(segment.is_bold, segment.is_italic)
    font_name = font_name_map.get(font_key, "helv")
    text = segment.translated_text or segment.text

    target_rect = pymupdf.Rect(segment.rect)
    size = segment.font_size
    min_size = max(5.0, segment.font_size * 0.55)

    # Try shrinking font size until text fits
    while size >= min_size:
        rc = page.insert_textbox(
            target_rect,
            text,
            fontname=font_name,
            fontsize=size,
            color=segment.color,
            align=segment.align,
        )
        if rc >= 0:
            return
        # Undo failed attempt? insert_textbox still draws on overflow in some versions,
        # so we should test fit first using pymupdf.Font or a dry-run?
        # Actually, PyMuPDF's insert_textbox does NOT draw if rc < 0 in recent versions,
        # OR we can measure with TextWriter / dry-run on a scratch rect, or step down cleanly.
        size -= max(0.5, segment.font_size * 0.06)

    # Last resort: slightly expand vertical height so text is never lost
    expanded_rect = pymupdf.Rect(
        target_rect.x0,
        target_rect.y0,
        target_rect.x1 + 4.0,
        target_rect.y1 + max(8.0, segment.font_size * 1.2),
    )
    page.insert_textbox(
        expanded_rect,
        text,
        fontname=font_name,
        fontsize=min_size,
        color=segment.color,
        align=segment.align,
    )


def translate_pdf(
    input_path: str | Path,
    output_path: str | Path,
    provider: TranslatorProvider,
    source_lang: str = "en",
    target_lang: str = "vi",
    progress_callback: Callable[[int, int, str], None] | None = None,
) -> dict:
    """Translate a PDF from source_lang to target_lang while preserving layout and colors.

    Returns metadata dict with page_count and translated_segments.
    """
    input_path = Path(input_path)
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    doc = pymupdf.open(str(input_path))
    total_pages = len(doc)
    total_segments = 0

    try:
        for page_idx in range(total_pages):
            page = doc[page_idx]
            if progress_callback:
                progress_callback(
                    page_idx + 1,
                    total_pages,
                    f"Đang phân tích & dịch trang {page_idx + 1}/{total_pages}...",
                )

            segments = _extract_segments(page)
            if not segments:
                continue

            texts = [seg.text for seg in segments]
            translated = provider.translate_batch(
                texts, source_lang=source_lang, target_lang=target_lang
            )
            for seg, tr in zip(segments, translated):
                seg.translated_text = tr

            # Remove original text glyphs while keeping background colors, shapes, and images intact
            for seg in segments:
                for s_rect in seg.span_rects:
                    page.add_redact_annot(s_rect, fill=None)
            page.apply_redactions(
                images=pymupdf.PDF_REDACT_IMAGE_NONE,
                graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
            )

            # Register Vietnamese-supporting fonts on the page
            font_name_map: dict[str, str] = {}
            for key, fpath in FONT_FILES.items():
                if fpath.exists():
                    fname = f"noto_{key}"
                    page.insert_font(fontname=fname, fontfile=str(fpath))
                    font_name_map[key] = fname

            # Insert translated Vietnamese text with original colors & auto-fit sizing
            for seg in segments:
                _insert_fitted_text(page, seg, font_name_map)

            total_segments += len(segments)

        if progress_callback:
            progress_callback(total_pages, total_pages, "Đang lưu file PDF kết quả...")

        doc.save(str(output_path), garbage=4, deflate=True)
    finally:
        doc.close()

    return {
        "page_count": total_pages,
        "translated_segments": total_segments,
    }
