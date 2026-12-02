"""Layout- and color-preserving PDF translator powered by PyMuPDF."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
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
    obstacles: list[pymupdf.Rect] = field(default_factory=list)


def _is_icon_glyph_span(span: dict) -> bool:
    """Spans made only of private-use glyphs are inline icons from a symbol font."""
    text = span.get("text", "")
    return bool(text.strip()) and all(
        0xE000 <= ord(c) <= 0xF8FF or c.isspace() for c in text
    )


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
    icon_glyph_rects: list[pymupdf.Rect] = []

    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue

        lines = block.get("lines", [])
        if not lines:
            continue

        # Build per-line summaries first
        line_infos: list[dict] = []
        for line in lines:
            all_spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
            icon_spans = [s for s in all_spans if _is_icon_glyph_span(s)]
            icon_glyph_rects.extend(pymupdf.Rect(s["bbox"]) for s in icon_spans)
            spans = [s for s in all_spans if not _is_icon_glyph_span(s)]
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

    for seg in segments:
        seg.obstacles = [r for r in icon_glyph_rects if r.intersects(seg.rect)]
    return segments


def _page_icon_rects(page: pymupdf.Page) -> list[pymupdf.Rect]:
    """Small images and small vector shapes on the page: candidate inline icons."""
    rects: list[pymupdf.Rect] = []
    try:
        for info in page.get_image_info():
            r = pymupdf.Rect(info["bbox"])
            if 4 <= r.width <= 60 and 4 <= r.height <= 60:
                rects.append(r)
        for d in page.get_drawings():
            r = pymupdf.Rect(d["rect"])
            if 5 <= r.width <= 40 and 5 <= r.height <= 40 and d.get("fill") is not None:
                rects.append(r)
    except Exception:
        pass
    return rects


def _attach_icon_obstacles(segments: list[TextSegment], icons: list[pymupdf.Rect]) -> None:
    """Attach icons that sit inside a segment's text area so text can flow around them."""
    for seg in segments:
        inner = pymupdf.Rect(seg.rect.x0 + 1, seg.rect.y0 + 1, seg.rect.x1 - 1, seg.rect.y1 - 1)
        for r in icons:
            if r.intersects(inner) and r.width < seg.rect.width * 0.5 and r not in seg.obstacles:
                seg.obstacles.append(r)


def _flow_text_around(
    page: pymupdf.Page,
    segment: TextSegment,
    font: pymupdf.Font,
    text: str,
) -> bool:
    """Lay translated words into segment.rect, skipping horizontal bands covered by icons.

    Returns True if everything fitted (text is drawn only on success).
    """
    rect = segment.rect
    pad = 2.0
    obstacles = [pymupdf.Rect(o.x0 - pad, o.y0 - 1, o.x1 + pad, o.y1 + 1) for o in segment.obstacles]
    words = text.split()
    min_size = max(5.0, segment.font_size * 0.55)
    size = segment.font_size

    while size >= min_size:
        lh = size * 1.2
        space = font.text_length(" ", fontsize=size)
        placed: list[tuple[float, float, str]] = []
        y = rect.y0
        idx = 0
        ok = True
        while idx < len(words):
            if y + lh > rect.y1 + 0.5:
                ok = False
                break
            band = pymupdf.Rect(rect.x0, y, rect.x1, y + lh)
            # free horizontal intervals on this line
            blocked = sorted(
                (max(o.x0, rect.x0), min(o.x1, rect.x1))
                for o in obstacles
                if o.intersects(band)
            )
            free: list[tuple[float, float]] = []
            cursor = rect.x0
            for bx0, bx1 in blocked:
                if bx0 > cursor:
                    free.append((cursor, bx0))
                cursor = max(cursor, bx1)
            if cursor < rect.x1:
                free.append((cursor, rect.x1))

            for fx0, fx1 in free:
                line_words: list[str] = []
                width = 0.0
                avail = fx1 - fx0
                while idx < len(words):
                    w = words[idx]
                    ww = font.text_length(w, fontsize=size)
                    need = ww if not line_words else width + space + ww
                    if need <= avail:
                        line_words.append(w)
                        width = need
                        idx += 1
                    elif not line_words and avail >= rect.width * 0.5:
                        # overlong unbreakable word: place it rather than loop forever
                        line_words.append(w)
                        width = ww
                        idx += 1
                    else:
                        break
                if line_words:
                    x = fx0
                    if segment.align == pymupdf.TEXT_ALIGN_CENTER and len(free) == 1:
                        x = fx0 + max(0.0, (fx1 - fx0 - width) / 2)
                    elif segment.align == pymupdf.TEXT_ALIGN_RIGHT and len(free) == 1:
                        x = fx1 - width
                    placed.append((x, y + size * 0.95, " ".join(line_words)))
                if idx >= len(words):
                    break
            y += lh
        if ok:
            tw = pymupdf.TextWriter(page.rect, color=segment.color)
            for x, baseline, line in placed:
                tw.append((x, baseline), line, font=font, fontsize=size)
            tw.write_text(page)
            return True
        size -= max(0.5, segment.font_size * 0.06)
    return False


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

    if segment.obstacles and font_name in font_name_map.values():
        key = next(k for k, v in font_name_map.items() if v == font_name)
        try:
            font = pymupdf.Font(fontfile=str(FONT_FILES[key]))
            if _flow_text_around(page, segment, font, text):
                return
        except Exception:
            pass  # fall back to the standard fitted textbox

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
        if progress_callback:
            progress_callback(0, total_pages, "Đang phân tích thuật ngữ của boardgame...")
        provider.prepare(
            [seg.text for p in doc for seg in _extract_segments(p)]
        )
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
            _attach_icon_obstacles(segments, _page_icon_rects(page))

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
