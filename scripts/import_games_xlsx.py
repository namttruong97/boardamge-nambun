"""Import / sync the shop's game list from the "Shop Nam Bún" spreadsheet into the inventory.

Usage (from the repo root):
    .venv/bin/python scripts/import_games_xlsx.py "Shop Nam Bún.xlsx" [--dry-run]
    .venv/bin/python scripts/import_games_xlsx.py --enrich            # fill details from BoardGameGeek

Sheet conventions ("Game Real" tab, columns: name, status, price, year, link, location):
- Row colour of the name cell: green = đang về (incoming, pre-order), red = hết hàng, anything else
  (white / the alternating light-blue banding) = còn hàng.
- Name: a leading "1." is just the old "incoming" marker and is stripped. "CN" = Chinese edition.
- Price is in thousands of VND (970 -> 970.000₫); a range like "1650-1750" takes the higher number.
- Status: "New seal…" -> new, "Like new" / "Unseal…" / "Used…" -> used; extra notes go into the description.

Re-running is safe: a row is matched to an existing game by (name, incoming) and updated in place
(price, condition, incoming/ETA; stock only moves for red rows or incoming games that arrived).

--enrich fetches category, players, playtime, cover image, description, BGG rating and weight from the
BoardGameGeek XML API (needs the BGG API token from Admin -> Cài đặt tiệm) and only fills empty fields.
Rows without a BGG link are looked up by name.
"""

from __future__ import annotations

import argparse
import re
import sys
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

import openpyxl  # noqa: E402

import database  # noqa: E402
from database import get_connection, normalize_text, slugify, utc_now_iso  # noqa: E402

GREEN, RED = "FF00FF00", "FFFF0000"
BGG_GAME_RE = re.compile(r"boardgamegeek\.com/boardgame(?:expansion)?/(\d+)")
SHEET = "Game Real"
DEFAULT_STOCK = 1


@dataclass
class SheetGame:
    row: int
    name: str
    condition: str
    price: float
    incoming: bool
    out_of_stock: bool
    incoming_eta: str
    bgg_id: int | None
    notes: list[str] = field(default_factory=list)

    @property
    def key(self) -> tuple[str, bool]:
        return normalize_text(self.name), self.incoming


def _fill(cell) -> str:  # noqa: ANN001
    f = cell.fill
    if not f or f.fill_type in (None, "none"):
        return ""
    return f.fgColor.rgb if f.fgColor.type == "rgb" else ""


def _price(raw) -> float:  # noqa: ANN001
    if isinstance(raw, (int, float)):
        return float(raw) * 1000
    nums = [float(n) for n in re.findall(r"\d+(?:\.\d+)?", str(raw or ""))]
    return max(nums) * 1000 if nums else 0.0


def _condition(status: str) -> tuple[str, list[str]]:
    s = (status or "").strip()
    low = normalize_text(s)
    if low.startswith(("like new", "unseal", "used")):
        return "used", [s]
    if not low.startswith("new seal"):  # e.g. the game name typed into the status column
        return "new", []
    extra = s.split(",", 1)[1].strip() if "," in s else ""
    return "new", [extra] if extra else []


def _link_matches(name: str, link: str) -> bool:
    """A BGG link ends with the game's slug; it's wrong when it shares no word with the row's name."""
    m = re.search(r"/boardgame(?:expansion)?/\d+/([^/?#]+)", link)
    if not m:  # link without a slug (…/boardgame/12345): nothing to compare
        return True
    slug_words = set(m.group(1).lower().split("-"))
    name_words = set(re.findall(r"[a-z0-9]+", normalize_text(name)))
    joined_slug = m.group(1).replace("-", "").lower()
    joined_name = "".join(name_words)
    if joined_slug in joined_name or joined_name in joined_slug:  # "Day Dream" ~ "daydream"
        return True
    return bool((slug_words & name_words) - {"the", "of", "a", "and", "game"})


def read_sheet(path: Path) -> list[SheetGame]:
    ws = openpyxl.load_workbook(path)[SHEET]
    games: list[SheetGame] = []
    links: dict[int, str] = {}
    for r in ws.iter_rows(min_row=2):
        raw_name = r[0].value
        if raw_name is None or not str(raw_name).strip():
            continue
        name = re.sub(r"^\s*1\.\s*", "", str(raw_name)).strip()
        colour = _fill(r[0])
        incoming, out = colour == GREEN, colour == RED
        condition, notes = _condition(str(r[1].value or ""))
        if re.search(r"\bCN\b", name):
            notes.append("Bản tiếng Trung (CN)")
        location = str(r[5].value or "").strip()
        eta = "" if not incoming or "stock" in normalize_text(location) else location
        link = str(r[4].value or "")
        m = BGG_GAME_RE.search(link)
        links[r[0].row] = link
        games.append(
            SheetGame(
                row=r[0].row,
                name=name,
                condition=condition,
                price=_price(r[2].value),
                incoming=incoming,
                out_of_stock=out,
                incoming_eta=eta,
                bgg_id=int(m.group(1)) if m else None,
                notes=notes,
            )
        )
    # A BGG id shared by rows with different names means a copy-paste slip: drop the link on the
    # row(s) whose name doesn't match the link's slug, so --enrich looks them up by name instead.
    by_id: dict[int, list[SheetGame]] = {}
    for g in games:
        if g.bgg_id:
            by_id.setdefault(g.bgg_id, []).append(g)
    for rows in by_id.values():
        if len({normalize_text(g.name) for g in rows}) > 1:
            for g in rows:
                if not _link_matches(g.name, links[g.row]):
                    print(f"! Dòng {g.row}: link BGG thuộc game khác ({links[g.row]}) — '{g.name}' sẽ được tìm lại theo tên")
                    g.bgg_id = None
    return games


def _notes_text(notes: list[str]) -> str:
    return "\n".join(f"• {n[:1].upper() + n[1:]}" for n in notes if n)


def sync(games: list[SheetGame], dry_run: bool = False) -> dict:
    stats = {"created": 0, "updated": 0, "unchanged": 0}
    conn = get_connection()
    try:
        existing = {(normalize_text(r["name"]), bool(r["incoming"])): r for r in conn.execute("SELECT * FROM games")}
        now = utc_now_iso()
        for g in games:
            row = existing.get(g.key)
            bgg_url = f"https://boardgamegeek.com/boardgame/{g.bgg_id}" if g.bgg_id else ""
            if row is None:
                stock = 0 if (g.out_of_stock or g.incoming) else DEFAULT_STOCK
                tag = "ĐANG VỀ" if g.incoming else "HẾT" if g.out_of_stock else f"tồn {stock}"
                print(f"+ {g.name:<45} {g.price:>11,.0f}₫  {g.condition:<4} {tag} {g.incoming_eta}")
                stats["created"] += 1
                if dry_run:
                    continue
                slug = slugify(g.name)
                n = 1
                while conn.execute("SELECT 1 FROM games WHERE slug = ?", (slug,)).fetchone():
                    n += 1
                    slug = f"{slugify(g.name)}-{n}"
                conn.execute(
                    """
                    INSERT INTO games (name, slug, condition, price, stock, description, bgg_url,
                                       incoming, incoming_eta, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (g.name, slug, g.condition, g.price, stock, _notes_text(g.notes), bgg_url,
                     int(g.incoming), g.incoming_eta, now, now),
                )
                continue

            updates: dict[str, object] = {}
            if row["price"] != g.price:
                updates["price"] = g.price
            if row["condition"] != g.condition:
                updates["condition"] = g.condition
            if bool(row["incoming"]) != g.incoming:
                updates["incoming"] = int(g.incoming)
            if row["incoming_eta"] != g.incoming_eta:
                updates["incoming_eta"] = g.incoming_eta
            if g.out_of_stock and row["stock"] != 0:
                updates["stock"] = 0
            elif not g.incoming and not g.out_of_stock and row["stock"] <= 0:
                updates["stock"] = DEFAULT_STOCK  # arrived / back in stock
            if bgg_url and not row["bgg_url"]:
                updates["bgg_url"] = bgg_url
            if not updates:
                stats["unchanged"] += 1
                continue
            print(f"~ {g.name:<45} {updates}")
            stats["updated"] += 1
            if not dry_run:
                updates["updated_at"] = now
                cols = ", ".join(f"{c} = ?" for c in updates)
                conn.execute(f"UPDATE games SET {cols} WHERE id = ?", [*updates.values(), row["id"]])
        if not dry_run:
            conn.commit()
    finally:
        conn.close()
    return stats


# ---------------------------------------------------------------- BoardGameGeek enrichment
_SEARCH_NOISE = re.compile(
    r"\b(CN|KS|Bundle|All[- ]In|Deluxe|Retail|Mới|EXP|\+\s*exp\w*)\b|^DiceTree Game\s*-\s*|[:\-–]\s*$", re.I
)


def _search_query(name: str) -> str:
    q = _SEARCH_NOISE.sub(" ", name)
    q = re.sub(r"\s*\+.*$", "", q)  # "Lure + exp" -> "Lure"
    return " ".join(q.split()).strip(" -:")


def enrich(limit: int | None = None, pause: float = 2.5) -> dict:
    from routers.bgg import BGG_API_BASE, _fetch_bgg_xml, _get_bgg_token, parse_bgg_search_xml, parse_bgg_thing_xml

    token = _get_bgg_token()  # raises a clear error when the admin hasn't saved a token yet
    stats = {"enriched": 0, "searched": 0, "not_found": 0}
    conn = get_connection()
    try:
        rows = conn.execute(
            "SELECT * FROM games WHERE image_url = '' OR category = '' OR players = '' ORDER BY id"
        ).fetchall()
        for row in rows[:limit] if limit else rows:
            m = BGG_GAME_RE.search(row["bgg_url"] or "")
            bgg_id = int(m.group(1)) if m else None
            if bgg_id is None:
                query = _search_query(row["name"])
                results = parse_bgg_search_xml(
                    _fetch_bgg_xml(f"{BGG_API_BASE}/search", {"query": query, "type": "boardgame"}, token), query
                )
                time.sleep(pause)
                stats["searched"] += 1
                if not results:
                    print(f"? Không tìm thấy trên BGG: {row['name']} (tìm '{query}')")
                    stats["not_found"] += 1
                    continue
                bgg_id = results[0]["id"]
                print(f"  tìm '{query}' -> {results[0]['name']} ({results[0]['year_published']}) #{bgg_id}")
            try:
                info = parse_bgg_thing_xml(
                    _fetch_bgg_xml(f"{BGG_API_BASE}/thing", {"id": str(bgg_id), "stats": "1"}, token)
                )
            except (ET.ParseError, Exception) as exc:  # noqa: BLE001
                print(f"! Lỗi BGG #{bgg_id} {row['name']}: {getattr(exc, 'detail', exc)}")
                time.sleep(pause)
                continue
            time.sleep(pause)
            updates: dict[str, object] = {}
            for col in ("category", "players", "playtime", "image_url"):
                if not row[col] and info.get(col):
                    updates[col] = info[col]
            for col in ("bgg_rating", "bgg_weight"):
                if row[col] is None and info.get(col) is not None:
                    updates[col] = info[col]
            if not row["bgg_url"]:
                updates["bgg_url"] = info["bgg_url"]
            if info.get("description") and info["description"] not in (row["description"] or ""):
                notes = (row["description"] or "").strip()
                updates["description"] = f"{notes}\n\n{info['description']}" if notes else info["description"]
            if updates:
                updates["updated_at"] = utc_now_iso()
                cols = ", ".join(f"{c} = ?" for c in updates)
                conn.execute(f"UPDATE games SET {cols} WHERE id = ?", [*updates.values(), row["id"]])
                conn.commit()
                stats["enriched"] += 1
                print(f"✓ {row['name']}  ← BGG #{bgg_id} {info['name']}")
    finally:
        conn.close()
    return stats


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("xlsx", nargs="?", help='File xlsx tải từ Google Sheets ("Shop Nam Bún.xlsx")')
    ap.add_argument("--dry-run", action="store_true", help="Chỉ liệt kê thay đổi, không ghi")
    ap.add_argument("--enrich", action="store_true", help="Lấy thông tin game từ BoardGameGeek")
    ap.add_argument("--limit", type=int, default=None, help="Giới hạn số game khi --enrich")
    args = ap.parse_args()
    if not args.xlsx and not args.enrich:
        ap.error("cần file xlsx hoặc --enrich")
    database.init_db()
    if args.xlsx:
        games = read_sheet(Path(args.xlsx))
        stats = sync(games, dry_run=args.dry_run)
        print(f"\n{len(games)} dòng: {stats['created']} thêm mới, {stats['updated']} cập nhật, "
              f"{stats['unchanged']} không đổi{' (dry-run)' if args.dry_run else ''}.")
    if args.enrich and not args.dry_run:
        print("\n" + str(enrich(limit=args.limit)))


if __name__ == "__main__":
    main()
