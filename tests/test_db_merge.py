"""scripts/db_merge.py: three-way merge of local + VPS databases without losing data."""

from __future__ import annotations

import importlib.util
import shutil
import sqlite3
import sys
from pathlib import Path

import pytest

import database

_spec = importlib.util.spec_from_file_location(
    "db_merge", Path(__file__).resolve().parent.parent / "scripts" / "db_merge.py"
)
m = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = m
_spec.loader.exec_module(m)

LOCAL_DIR = "/Users/me/boardamge-nambun"
VPS_DIR = "/home/me/boardamge-nambun"


def _ts(n: int) -> str:
    return f"2026-12-0{n}T00:00:00.000000+00:00"


def add_game(db: Path, slug: str, stock: int = 5, price: float = 100000, ts: str = _ts(1)) -> int:
    with sqlite3.connect(db) as c:
        cur = c.execute(
            "INSERT INTO games (name, slug, price, import_price, stock, created_at, updated_at) "
            "VALUES (?, ?, ?, 50000, ?, ?, ?)",
            (slug.title(), slug, price, stock, ts, ts),
        )
        return cur.lastrowid


def sell(db: Path, game_id: int, buyer: str, qty: int, ts: str) -> None:
    with sqlite3.connect(db) as c:
        c.execute("UPDATE games SET stock = stock - ?, updated_at = ? WHERE id = ?", (qty, ts, game_id))
        c.execute(
            "INSERT INTO orders (game_id, buyer_name, quantity, sale_price, cost_price, created_at) "
            "VALUES (?, ?, ?, 100000, 50000, ?)",
            (game_id, buyer, qty, ts),
        )


def q(db: Path, sql: str, *params):
    with sqlite3.connect(db) as c:
        return c.execute(sql, params).fetchall()


@pytest.fixture()
def dbs(tmp_path: Path):
    """base/local/vps copies that were identical at the last sync."""
    base = tmp_path / "base.db"
    database.init_db(base)
    add_game(base, "catan")
    add_game(base, "azul")
    with sqlite3.connect(base) as c:
        c.execute(
            "INSERT INTO translated_rules (game_name, normalized_name, file_hash, original_filename, "
            "input_path, output_path, created_at) VALUES ('Catan', 'catan', 'abc', 'c.pdf', ?, ?, ?)",
            (f"{VPS_DIR}/uploads/j1.pdf", f"{VPS_DIR}/outputs/j1_vi.pdf", _ts(1)),
        )
        c.execute("UPDATE settings SET value = 'x' WHERE key = 'shop_name'")
        c.execute("INSERT INTO settings (key, value) VALUES ('showcase_game_ids', '2,1')")
    local, vps = tmp_path / "local.db", tmp_path / "vps.db"
    shutil.copy(base, local)
    shutil.copy(base, vps)
    return base, local, vps


def run_sync(base: Path, local: Path, vps: Path, prefer: str = "vps"):
    state, report = m.merge(m.load_snapshot(base), m.load_snapshot(local), m.load_snapshot(vps), prefer)
    m.write_state(local, state, LOCAL_DIR, expect_fingerprint=m.fingerprint(local))
    m.write_state(vps, state, VPS_DIR)
    shutil.copy(vps, base)
    return report


def test_orders_on_both_sides_are_all_kept_and_stock_adds_up(dbs):
    base, local, vps = dbs
    sell(local, 1, "An", 1, _ts(2))
    sell(vps, 1, "Bình", 2, _ts(3))

    report = run_sync(base, local, vps)

    for db in (local, vps):
        assert sorted(r[0] for r in q(db, "SELECT buyer_name FROM orders")) == ["An", "Bình"]
        assert q(db, "SELECT stock FROM games WHERE slug='catan'") == [(2,)]  # 5 - 1 - 2
    assert m.fingerprint(local) == m.fingerprint(vps)
    assert any("cộng dồn" in c for c in report.conflicts)


def test_edits_on_different_fields_both_survive(dbs):
    base, local, vps = dbs
    with sqlite3.connect(local) as c:
        c.execute("UPDATE games SET price = 120000, updated_at = ? WHERE id = 1", (_ts(2),))
    with sqlite3.connect(vps) as c:
        c.execute("UPDATE games SET category = 'Strategy', updated_at = ? WHERE id = 1", (_ts(3),))

    run_sync(base, local, vps)

    for db in (local, vps):
        assert q(db, "SELECT price, category FROM games WHERE id = 1") == [(120000, "Strategy")]


def test_same_field_conflict_takes_newer_edit(dbs):
    base, local, vps = dbs
    with sqlite3.connect(local) as c:
        c.execute("UPDATE games SET price = 1, updated_at = ? WHERE id = 2", (_ts(5),))
    with sqlite3.connect(vps) as c:
        c.execute("UPDATE games SET price = 2, updated_at = ? WHERE id = 2", (_ts(3),))

    report = run_sync(base, local, vps)

    assert q(vps, "SELECT price FROM games WHERE id = 2") == [(1,)]
    assert any("price" in c and "LOCAL" in c for c in report.conflicts)


def test_new_games_with_clashing_ids_get_distinct_ids_and_orders_follow(dbs):
    base, local, vps = dbs
    gl = add_game(local, "wingspan", ts=_ts(2))
    gv = add_game(vps, "root", ts=_ts(3))
    assert gl == gv == 3
    sell(vps, gv, "Chi", 1, _ts(4))

    run_sync(base, local, vps)

    for db in (local, vps):
        games = dict(q(db, "SELECT slug, id FROM games"))
        assert games["wingspan"] == 3 and games["root"] == 4
        assert q(db, "SELECT g.slug FROM orders o JOIN games g ON g.id = o.game_id") == [("root",)]
        assert q(db, "SELECT stock FROM games WHERE slug='root'") == [(4,)]


def test_delete_follows_unless_other_side_still_uses_it(dbs):
    base, local, vps = dbs
    with sqlite3.connect(local) as c:
        c.execute("DELETE FROM games WHERE id IN (1, 2)")
    sell(vps, 2, "Dũng", 1, _ts(4))  # VPS sold azul after local deleted it

    report = run_sync(base, local, vps)

    for db in (local, vps):
        assert [r[0] for r in q(db, "SELECT slug FROM games")] == ["azul"]  # catan deleted, azul kept
        assert q(db, "SELECT buyer_name FROM orders") == [("Dũng",)]
    assert any("catan" in d.lower() for d in report.deleted)


def test_rule_paths_follow_each_machine_and_showcase_ids_survive(dbs):
    base, local, vps = dbs
    with sqlite3.connect(local) as c:
        c.execute("UPDATE translated_rules SET status = 'approved', reviewed_at = ?", (_ts(2),))

    run_sync(base, local, vps)

    assert q(local, "SELECT output_path, status FROM translated_rules") == [
        (f"{LOCAL_DIR}/outputs/j1_vi.pdf", "approved")
    ]
    assert q(vps, "SELECT output_path FROM translated_rules") == [(f"{VPS_DIR}/outputs/j1_vi.pdf",)]
    assert q(vps, "SELECT value FROM settings WHERE key='showcase_game_ids'") == [("2,1",)]


def test_second_sync_is_a_no_op(dbs):
    base, local, vps = dbs
    sell(local, 1, "An", 1, _ts(2))
    add_game(vps, "root", ts=_ts(3))
    run_sync(base, local, vps)
    before = m.fingerprint(local)

    report = run_sync(base, local, vps)

    assert report.is_empty()
    assert m.fingerprint(local) == before == m.fingerprint(vps)


def test_first_sync_without_base_keeps_everything(dbs):
    _, local, vps = dbs
    sell(local, 1, "An", 1, _ts(2))
    sell(vps, 2, "Bình", 1, _ts(3))

    state, report = m.merge(None, m.load_snapshot(local), m.load_snapshot(vps))

    assert sorted(o["buyer_name"] for o in state.tables["orders"]) == ["An", "Bình"]
    assert report.warnings


def test_write_aborts_when_db_changed_during_sync(dbs):
    base, local, vps = dbs
    fp = m.fingerprint(local)
    sell(local, 1, "Late", 1, _ts(5))
    state, _ = m.merge(m.load_snapshot(base), m.load_snapshot(base), m.load_snapshot(vps))

    with pytest.raises(RuntimeError):
        m.write_state(local, state, LOCAL_DIR, expect_fingerprint=fp)
    assert q(local, "SELECT buyer_name FROM orders") == [("Late",)]


def add_customer(db: Path, name: str, phone: str, ts: str) -> int:
    with sqlite3.connect(db) as c:
        return c.execute(
            "INSERT INTO customers (name, phone, created_at, updated_at) VALUES (?, ?, ?, ?)",
            (name, phone, ts, ts),
        ).lastrowid


def test_same_new_customer_on_both_sides_becomes_one_and_orders_follow(dbs):
    base, local, vps = dbs
    add_customer(local, "Other", "0911111111", _ts(2))  # pushes ids apart on local
    cl = add_customer(local, "Lan", "0901234567", _ts(2))
    cv = add_customer(vps, "Lan N", "0901234567", _ts(3))
    assert (cl, cv) == (2, 1)
    for db, cid, buyer, ts in ((local, cl, "Lan", _ts(4)), (vps, cv, "Lan N", _ts(5))):
        sell(db, 1, buyer, 1, ts)
        with sqlite3.connect(db) as c:
            c.execute("UPDATE orders SET customer_id = ? WHERE buyer_name = ?", (cid, buyer))

    run_sync(base, local, vps)

    for db in (local, vps):
        assert sorted(q(db, "SELECT phone FROM customers")) == [("0901234567",), ("0911111111",)]
        rows = q(db, "SELECT c.phone, o.buyer_name FROM orders o JOIN customers c ON c.id = o.customer_id")
        assert sorted(rows) == [("0901234567", "Lan"), ("0901234567", "Lan N")]
    assert m.fingerprint(local) == m.fingerprint(vps)


def test_write_refuses_target_without_new_columns(dbs, tmp_path):
    base, local, vps = dbs
    with sqlite3.connect(local) as c:
        c.execute("UPDATE orders SET order_code = 'DH1'")
    sell(local, 1, "An", 1, _ts(2))
    with sqlite3.connect(local) as c:
        c.execute("UPDATE orders SET order_code = 'DH1'")
    old = tmp_path / "old.db"
    with sqlite3.connect(old) as c:  # an old schema without order_code / customer_id / customers
        for sql in q(local, "SELECT sql FROM sqlite_master WHERE type='table' AND name IN ('games','orders','stock_imports','settings','translated_rules')"):
            c.execute(sql[0].replace(", order_code TEXT NOT NULL DEFAULT ''", "").replace(
                ", customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL", ""))
    state = m.state_from_snapshot(m.load_snapshot(local))
    with pytest.raises(RuntimeError, match="deploy"):
        m.write_state(old, state, VPS_DIR)
