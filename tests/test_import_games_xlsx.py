"""scripts/import_games_xlsx.py: colour conventions, price/condition parsing, idempotent sync."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import openpyxl
from openpyxl.styles import PatternFill
from fastapi.testclient import TestClient

_spec = importlib.util.spec_from_file_location(
    "import_games_xlsx", Path(__file__).resolve().parent.parent / "scripts" / "import_games_xlsx.py"
)
imp = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = imp  # dataclasses need the module registered
_spec.loader.exec_module(imp)

GREEN, RED, WHITE, BAND = "FF00FF00", "FFFF0000", "FFFFFFFF", "FFE8F0FE"


def _sheet(tmp_path: Path, rows: list[tuple]) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Game Real"
    ws.append(["CN mean Chinese version", "Status", "Price", "Year", "Link", "Location"])
    for colour, *values in rows:
        ws.append(values)
        for cell in ws[ws.max_row]:
            cell.fill = PatternFill("solid", fgColor=colour)
    path = tmp_path / "shop.xlsx"
    wb.save(path)
    return path


ROWS = [
    (GREEN, "1. Queen Alice", "New seal", "1650-1750", 2025, "https://boardgamegeek.com/boardgame/1/queen-alice", "tháng 12/ delay"),
    (GREEN, "1. Magical Athlete: Second Wind", "New seal", 900, 2025, "https://boardgamegeek.com/boardgame/7/unmatched-the-witcher", "in stock - Huế"),
    (GREEN, "1. Unmatched: The Witcher", "New seal", 1200, 2025, "https://boardgamegeek.com/boardgame/7/unmatched-the-witcher", "in stock - Huế"),
    (WHITE, "Bombastic", "New seal", 500, 2025, "https://boardgamegeek.com/boardgame/2/bombastic", "in stock - Huế"),
    (GREEN, "1. Bombastic", "New seal", 480, 2025, "https://boardgamegeek.com/boardgame/2/bombastic", "tháng 12"),
    (BAND, "Tabriz CN", "New seal, kèm promo", 650, 2024, "https://boardgamegeek.com/boardgame/3/tabriz", "in stock - Huế"),
    (WHITE, "Squeaky", "Unseal, bọc hộp, chưa chơi", 650, 2024, "chưa có link bgg", "in stock - Huế"),
    (RED, "Diables", "New seal", 2000, 2026, "https://boardgamegeek.com/boardgame/4/diables", "in stock - Huế"),
]


def test_read_sheet_applies_colour_and_text_conventions(tmp_path: Path) -> None:
    games = {(g.name, g.incoming): g for g in imp.read_sheet(_sheet(tmp_path, ROWS))}
    qa = games[("Queen Alice", True)]
    assert qa.price == 1_750_000 and qa.incoming_eta == "tháng 12/ delay"
    assert games[("Magical Athlete: Second Wind", True)].bgg_id is None  # copy-pasted link dropped
    assert games[("Unmatched: The Witcher", True)].bgg_id == 7
    assert games[("Magical Athlete: Second Wind", True)].incoming_eta == ""  # "in stock" isn't an ETA
    assert ("Bombastic", False) in games and ("Bombastic", True) in games
    tabriz = games[("Tabriz CN", False)]
    assert not tabriz.incoming and not tabriz.out_of_stock  # light-blue banding = in stock
    assert tabriz.notes == ["kèm promo", "Bản tiếng Trung (CN)"]
    sq = games[("Squeaky", False)]
    assert sq.condition == "used" and sq.bgg_id is None
    assert games[("Diables", False)].out_of_stock


def test_sync_creates_then_updates_in_place(isolated_env, tmp_path: Path) -> None:
    client: TestClient = isolated_env["client"]
    path = _sheet(tmp_path, ROWS)
    assert imp.sync(imp.read_sheet(path))["created"] == len(ROWS)
    items = {(g["name"], g["incoming"]): g for g in client.get("/api/games").json()["items"]}
    assert items[("Bombastic", False)]["stock"] == 1
    assert items[("Bombastic", True)]["stock"] == 0 and items[("Bombastic", True)]["incoming_eta"] == "tháng 12"
    assert items[("Diables", False)]["stock"] == 0
    assert "Bản tiếng Trung (CN)" in items[("Tabriz CN", False)]["description"]

    # second run: nothing changes; then Queen Alice's price changes and Diables is back in stock
    assert imp.sync(imp.read_sheet(path)) == {"created": 0, "updated": 0, "unchanged": len(ROWS)}
    rows = [list(r) for r in ROWS]
    rows[0][3] = 1800
    rows[-1][0] = WHITE
    stats = imp.sync(imp.read_sheet(_sheet(tmp_path, [tuple(r) for r in rows])))
    assert stats["updated"] == 2
    items = {(g["name"], g["incoming"]): g for g in client.get("/api/games").json()["items"]}
    assert items[("Queen Alice", True)]["price"] == 1_800_000
    assert items[("Diables", False)]["stock"] == 1
