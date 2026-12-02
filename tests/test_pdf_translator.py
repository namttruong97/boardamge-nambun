"""Tests for layout- and color-preserving PDF translation and FastAPI endpoints."""

from __future__ import annotations

from pathlib import Path

import pymupdf
from fastapi.testclient import TestClient

from app import app
from translator.pdf_processor import translate_pdf
from translator.providers import TranslatorProvider


class MockVietnameseProvider(TranslatorProvider):
    """Deterministic mock translator for offline testing."""

    _MAPPING = {
        "Annual Financial Report": "Báo Cáo Tài Chính Thường Niên",
        "Executive Summary": "Tóm Tắt Điều Hành",
        "Revenue grew by 25% compared to last year across all regions.": (
            "Doanh thu tăng 25% so với năm ngoái trên tất cả các khu vực."
        ),
        "Important Note: All figures are audited.": "Lưu ý quan trọng: Mọi số liệu đều đã được kiểm toán.",
    }

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        return [self._MAPPING.get(t.strip(), f"[VI] {t}") for t in texts]


def _create_sample_pdf(path: Path) -> None:
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)

    # Blue header banner with white text
    page.draw_rect(pymupdf.Rect(40, 40, 555, 100), color=None, fill=(0.1, 0.3, 0.7))
    page.insert_text((55, 78), "Annual Financial Report", fontsize=20, color=(1, 1, 1))

    # Colored heading
    page.insert_text((40, 140), "Executive Summary", fontsize=15, color=(0.8, 0.2, 0.1))

    # Body paragraph
    page.insert_textbox(
        pymupdf.Rect(40, 160, 555, 220),
        "Revenue grew by 25% compared to last year across all regions.",
        fontsize=11,
        color=(0.15, 0.15, 0.15),
    )

    # Yellow callout box
    page.draw_rect(pymupdf.Rect(40, 240, 555, 290), color=(0.8, 0.6, 0.0), fill=(1.0, 0.96, 0.8))
    page.insert_text(
        (55, 270),
        "Important Note: All figures are audited.",
        fontsize=11,
        color=(0.3, 0.2, 0.0),
    )

    doc.save(str(path))
    doc.close()


def test_translate_pdf_preserves_colors_and_shapes(tmp_path: Path) -> None:
    src_pdf = tmp_path / "sample_en.pdf"
    dst_pdf = tmp_path / "sample_vi.pdf"
    _create_sample_pdf(src_pdf)

    stats = translate_pdf(src_pdf, dst_pdf, MockVietnameseProvider())

    assert stats["page_count"] == 1
    assert stats["translated_segments"] >= 4
    assert dst_pdf.exists()

    out_doc = pymupdf.open(str(dst_pdf))
    out_page = out_doc[0]
    full_text = out_page.get_text("text")

    assert "Báo Cáo Tài Chính Thường Niên" in full_text
    assert "Tóm Tắt Điều Hành" in full_text
    assert "Doanh thu tăng 25%" in full_text
    assert "Lưu ý quan trọng" in full_text

    # Verify background drawings (blue banner + yellow box) are still present
    drawings = out_page.get_drawings()
    assert len(drawings) >= 2

    # Verify white text color on banner was preserved
    text_dict = out_page.get_text("dict")
    colors = {
        span["color"]
        for block in text_dict["blocks"]
        if block["type"] == 0
        for line in block["lines"]
        for span in line["spans"]
    }
    assert 0xFFFFFF in colors
    out_doc.close()


def test_web_ui_and_api_validation(tmp_path: Path) -> None:
    client = TestClient(app)

    home_resp = client.get("/")
    assert home_resp.status_code == 200
    assert "Boardgame Nam Bún" in home_resp.text or "Dịch PDF Tiếng Anh" in home_resp.text

    bad_resp = client.post(
        "/api/translate",
        files={"file": ("not_a_pdf.txt", b"hello", "text/plain")},
        data={"provider": "google"},
    )
    assert bad_resp.status_code == 400
