"""Import already-translated Vietnamese rulebook PDFs into the rules library.

Usage (from the repo root):
    .venv/bin/python scripts/import_rules.py --translator "Duy Phùng" path/to/folder-or-file.pdf [...]

- Folders are scanned recursively for *.pdf.
- The game name comes from the file name, minus "VH-" prefixes and "- Việt Hóa" style suffixes
  (override one file with  "path.pdf=Game Name").
- Files are copied into outputs/, saved as approved rules with provider "manual", and skipped
  when the exact same file (SHA-256) is already in the library. Use --dry-run to preview.
"""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import sys
import unicodedata
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

import pymupdf  # noqa: E402

import database  # noqa: E402
from database import get_connection, normalize_text, unique_rule_slug, utc_now_iso  # noqa: E402

_PREFIX = re.compile(r"^\s*(vh|viet\s*hoa)\s*[-_:]\s*", re.I)
_SUFFIX = re.compile(r"\s*[-_(\[]?\s*(viet\s*hoa|ban\s*dich|tieng\s*viet|vh)\s*[)\]]?\s*$", re.I)


def game_name_from_filename(path: Path) -> str:
    """'VH-Durian.pdf' -> 'Durian', 'Magical Athlete - Viet Hoa.pdf' -> 'Magical Athlete'."""
    # NFC + single spaces so the diacritics-free copy below lines up character-for-character
    name = " ".join(unicodedata.normalize("NFC", path.stem).split())
    # match on a diacritics-free copy so "Việt Hóa" and "Viet Hoa" both work, but keep the original text
    plain = normalize_text(name)
    m = _PREFIX.match(plain)
    if m:
        name = name[len(m.group(0).rstrip()) :].lstrip(" -_:")
        plain = normalize_text(name)
    m = _SUFFIX.search(plain)
    if m and m.start() > 0:
        name = name[: len(name) - (len(plain) - m.start())].rstrip(" -_([")
    return " ".join(name.split()) or path.stem


def collect(targets: list[str]) -> list[tuple[Path, str | None]]:
    items: list[tuple[Path, str | None]] = []
    for raw in targets:
        override = None
        if "=" in raw and not Path(raw).exists():
            raw, override = raw.split("=", 1)
        p = Path(raw).expanduser()
        if p.is_dir():
            items += [(f, None) for f in sorted(p.rglob("*")) if f.suffix.lower() == ".pdf" and f.is_file()]
        elif p.is_file():
            items.append((p, override.strip() if override else None))
        else:
            print(f"! Không tìm thấy: {raw}")
    return items


def import_pdfs(targets: list[str], translator: str, outputs_dir: Path, dry_run: bool = False) -> dict:
    outputs_dir.mkdir(parents=True, exist_ok=True)
    stats = {"imported": 0, "skipped": 0, "failed": 0}
    conn = get_connection()
    try:
        for path, override in collect(targets):
            data = path.read_bytes()
            if not data.startswith(b"%PDF-"):
                print(f"✗ Không phải PDF: {path.name}")
                stats["failed"] += 1
                continue
            try:
                with pymupdf.open(stream=data, filetype="pdf") as doc:
                    page_count = doc.page_count
            except Exception as exc:  # corrupt / encrypted file
                print(f"✗ Không đọc được PDF {path.name}: {exc}")
                stats["failed"] += 1
                continue
            file_hash = hashlib.sha256(data).hexdigest()
            name = override or game_name_from_filename(path)
            dup = conn.execute("SELECT id, game_name FROM translated_rules WHERE file_hash = ?", (file_hash,)).fetchone()
            if dup:
                print(f"= Đã có sẵn (#{dup['id']} {dup['game_name']}): {path.name}")
                stats["skipped"] += 1
                continue
            print(f"{'~' if dry_run else '+'} {name}  ({page_count} trang)  ← {path.name}")
            if dry_run:
                stats["imported"] += 1
                continue
            dest = outputs_dir / f"{file_hash[:12]}_vi.pdf"
            shutil.copyfile(path, dest)
            now = utc_now_iso()
            conn.execute(
                """
                INSERT INTO translated_rules (
                    game_name, normalized_name, status, file_hash, original_filename, provider,
                    input_path, output_path, page_count, created_at, reviewed_at, translator, slug
                ) VALUES (?, ?, 'approved', ?, ?, 'manual', '', ?, ?, ?, ?, ?, ?)
                """,
                (
                    name,
                    normalize_text(name),
                    file_hash,
                    path.name,
                    str(dest),
                    page_count,
                    now,
                    now,
                    translator,
                    unique_rule_slug(conn, name),
                ),
            )
            conn.commit()
            stats["imported"] += 1
    finally:
        conn.close()
    return stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("paths", nargs="+", help="PDF files or folders (optionally file.pdf=Tên game)")
    ap.add_argument("--translator", required=True, help='Người dịch, ví dụ "Duy Phùng"')
    ap.add_argument("--dry-run", action="store_true", help="Chỉ liệt kê, không ghi vào app")
    args = ap.parse_args()
    database.init_db()
    stats = import_pdfs(args.paths, args.translator.strip(), REPO / "outputs", args.dry_run)
    print(f"\nXong: {stats['imported']} nhập{' (dry-run)' if args.dry_run else ''}, "
          f"{stats['skipped']} trùng, {stats['failed']} lỗi.")


if __name__ == "__main__":
    main()
