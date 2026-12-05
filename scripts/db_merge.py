"""Three-way merge of the shop's SQLite data between two copies (local machine + VPS).

How rows are matched
--------------------
After every successful sync both copies (and ``data/sync/base.db``) hold identical rows with
identical ids, so a row that existed at the last sync is recognised on each side by
``(id, created_at)``. Rows created after the last sync ("new" rows) are matched across sides by
a natural key (game slug, rulebook file hash, order/import content) so the same change is
never counted twice.

How values are merged
---------------------
* A field changed on one side only -> that side wins.
* A field changed on both sides to different values -> conflict, reported. Games use the
  side with the newer ``updated_at``; ``games.stock`` adds both sides' deltas instead
  (base + Δlocal + Δvps), so sales/imports made on both sides are all counted.
* A row deleted on one side and untouched on the other -> deleted. If the other side changed
  it (or new orders/imports still point at a game) it is kept, so nothing is lost.
* Orders and stock imports are append-only logs: new rows from both sides are all kept.

Tables synced: games, customers, stock_imports, orders, price_changes, stock_adjustments, translated_rules, settings.
Customers are matched by phone number.
Per-machine tables left untouched: admin_sessions, translation_uploads.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any, Callable

SIDES = ("local", "vps")
LOG_TABLES = ("orders", "stock_imports", "price_changes", "stock_adjustments")
PARENT_TABLES = ("games", "customers")
ROW_TABLES = ("games", "customers", "translated_rules", "orders", "stock_imports", "price_changes", "stock_adjustments")
# Foreign keys of log rows: column -> parent table (remapped to the merged ids).
FOREIGN_KEYS = {
    "orders": {"game_id": "games", "customer_id": "customers"},
    "stock_imports": {"game_id": "games"},
    "price_changes": {"game_id": "games"},
    "stock_adjustments": {"game_id": "games"},
}
ALL_FK_COLUMNS = {col for fks in FOREIGN_KEYS.values() for col in fks}
PATH_COLUMNS = ("input_path", "output_path")
SHOWCASE_KEY = "showcase_game_ids"

Row = dict[str, Any]


# --------------------------------------------------------------------------- snapshot I/O


@dataclass
class Snapshot:
    """Synced tables of one database, keyed by id (settings by key)."""

    tables: dict[str, dict[int, Row]]
    settings: dict[str, str]
    max_id: int  # highest id / sqlite_sequence value seen in any synced table

    def by_id(self, table: str) -> dict[int, Row]:
        return self.tables[table]


def _rel_path(value: str) -> str:
    """'/any/prefix/outputs/x_vi.pdf' -> 'outputs/x_vi.pdf' so both machines compare equal."""
    if not value:
        return ""
    p = PurePosixPath(value.replace("\\", "/"))
    return f"{p.parent.name}/{p.name}" if p.parent.name else p.name


def _table_exists(conn: sqlite3.Connection, table: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone() is not None


def load_snapshot(db_path: Path) -> Snapshot:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        return _snapshot_from_conn(conn)
    finally:
        conn.close()


def _snapshot_from_conn(conn: sqlite3.Connection) -> Snapshot:
    conn.row_factory = sqlite3.Row
    tables: dict[str, dict[int, Row]] = {}
    max_id = 0
    for table in ROW_TABLES:
        rows: dict[int, Row] = {}
        if _table_exists(conn, table):
            for r in conn.execute(f"SELECT * FROM {table}"):
                row = dict(r)
                if table == "translated_rules":
                    for col in PATH_COLUMNS:
                        if col in row:
                            row[col] = _rel_path(row[col] or "")
                rows[row["id"]] = row
                max_id = max(max_id, row["id"])
        tables[table] = rows
    if _table_exists(conn, "sqlite_sequence"):
        for r in conn.execute("SELECT seq FROM sqlite_sequence"):
            max_id = max(max_id, int(r[0] or 0))
    settings: dict[str, str] = {}
    if _table_exists(conn, "settings"):
        settings = {r["key"]: r["value"] for r in conn.execute("SELECT key, value FROM settings")}

    # Showcase stores game ids; compare it by slug so renumbered games still line up.
    if SHOWCASE_KEY in settings:
        games = tables["games"]
        slugs = []
        for part in settings[SHOWCASE_KEY].split(","):
            part = part.strip()
            if part.isdigit() and int(part) in games:
                slugs.append(games[int(part)]["slug"])
        settings[SHOWCASE_KEY] = ",".join(slugs)
    return Snapshot(tables=tables, settings=settings, max_id=max_id)


def fingerprint(db_path: Path) -> str:
    """Hash of every synced row — used to detect writes that happen while a sync runs."""
    return _fingerprint_snapshot(load_snapshot(db_path))


def _fingerprint_snapshot(snap: Snapshot) -> str:
    payload = {t: sorted(snap.tables[t].items()) for t in ROW_TABLES}
    payload["settings"] = sorted(snap.settings.items())
    return hashlib.sha256(json.dumps(payload, default=str, sort_keys=True).encode()).hexdigest()


# --------------------------------------------------------------------------- merged state


@dataclass
class Entry:
    table: str
    row: Row
    ids: dict[str, int | None]  # id of this row in base / local / vps (None = absent)
    fk_side: str  # which side's game ids the row's game_id refers to
    dropped: bool = False
    label: str = ""


@dataclass
class Report:
    added: list[str] = field(default_factory=list)  # "[local→vps] ..." style lines
    updated: list[str] = field(default_factory=list)
    deleted: list[str] = field(default_factory=list)
    conflicts: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def is_empty(self) -> bool:
        return not (self.added or self.updated or self.deleted or self.conflicts or self.warnings)

    def render(self) -> str:
        out = []
        for title, items in (
            ("Thêm mới", self.added),
            ("Cập nhật", self.updated),
            ("Xoá", self.deleted),
            ("Xung đột (đã tự xử lý)", self.conflicts),
            ("Cảnh báo", self.warnings),
        ):
            if items:
                out.append(f"{title} ({len(items)}):")
                out.extend(f"  - {line}" for line in items)
        return "\n".join(out) if out else "Không có thay đổi nào về dữ liệu."


@dataclass
class MergedState:
    """Final rows (with final ids) to write into BOTH databases."""

    tables: dict[str, list[Row]]
    settings: dict[str, str]  # showcase still as slugs; converted on write


def _label(table: str, row: Row) -> str:
    if table == "games":
        return f"game '{row.get('name')}'"
    if table == "translated_rules":
        return f"luật '{row.get('game_name')}'"
    if table == "customers":
        return f"khách '{row.get('name')}' ({row.get('phone')})"
    if table == "orders":
        return f"đơn {row.get('buyer_name')} ×{row.get('quantity')} ({row.get('created_at', '')[:16]})"
    if table == "stock_adjustments":
        return f"kiểm kê {row.get('difference'):+} ({row.get('created_at', '')[:16]})"
    if table == "price_changes":
        return f"đổi giá {row.get('old_price')} → {row.get('new_price')} ({row.get('created_at', '')[:16]})"
    return f"nhập kho ×{row.get('quantity')} ({row.get('created_at', '')[:16]})"


def _short(value: Any, limit: int = 60) -> str:
    text = repr(value)
    return text if len(text) <= limit else text[: limit - 1] + "…'"


def _newer_side(table: str, l: Row, v: Row, prefer: str) -> str:
    col = {"games": "updated_at", "customers": "updated_at", "translated_rules": "reviewed_at"}.get(table)
    if col:
        lt, vt = l.get(col) or "", v.get(col) or ""
        if lt != vt:
            return "local" if lt > vt else "vps"
    return prefer


def _merge3(table: str, b: Row | None, l: Row, v: Row, prefer: str, report: Report) -> Row:
    """Field-level merge of one row present on both sides (b=None when there is no common base)."""
    out: Row = {}
    winner = _newer_side(table, l, v, prefer)
    for col in sorted(set(l) | set(v)):
        if col == "id":
            continue
        lv, vv = l.get(col), v.get(col)
        bv = b.get(col) if b else None
        if col in FOREIGN_KEYS.get(table, {}):
            out[col] = lv  # id spaces may differ; remapped through the local side's parents later
            continue
        if lv == vv:
            out[col] = lv
        elif b is not None and lv == bv:
            out[col] = vv
        elif b is not None and vv == bv:
            out[col] = lv
        elif col == "updated_at":
            out[col] = max(lv or "", vv or "")
        elif table == "games" and col == "stock" and b is not None:
            merged = int(bv or 0) + (int(lv or 0) - int(bv or 0)) + (int(vv or 0) - int(bv or 0))
            out[col] = max(merged, 0)
            report.conflicts.append(
                f"{_label(table, l)}: tồn kho đổi ở cả 2 bên (gốc {bv}, local {lv}, VPS {vv}) → cộng dồn = {merged}"
            )
            if merged < 0:
                report.warnings.append(f"{_label(table, l)}: bán vượt tồn kho ({merged}), đặt về 0 — kiểm tra lại!")
        else:
            out[col] = lv if winner == "local" else vv
            report.conflicts.append(
                f"{_label(table, l)}: '{col}' khác nhau (local={_short(lv)}, VPS={_short(vv)}) → lấy bản {winner.upper()}"
            )
    return out


def _natural_key(table: str, row: Row) -> tuple:
    if table == "games":
        return ("slug", row.get("slug"))
    if table == "translated_rules":
        return ("hash", row.get("file_hash"))
    if table == "customers":
        return ("phone", row.get("phone"))
    # Logs: content signature (created_at has microseconds, so it is effectively unique).
    skip = {"id", *ALL_FK_COLUMNS}
    return tuple(sorted((k, v) for k, v in row.items() if k not in skip))


def _merge_rows(
    table: str,
    base: Snapshot | None,
    local: Snapshot,
    vps: Snapshot,
    prefer: str,
    report: Report,
) -> list[Entry]:
    entries: list[Entry] = []
    b_rows = base.by_id(table) if base else {}
    sides = {"local": local.by_id(table), "vps": vps.by_id(table)}
    matched: dict[str, set[int]] = {"local": set(), "vps": set()}

    def same_identity(a: Row | None, b: Row) -> bool:
        return a is not None and a.get("created_at") == b.get("created_at")

    # 1) rows that existed at the last sync
    for bid, b in b_rows.items():
        l = sides["local"].get(bid)
        v = sides["vps"].get(bid)
        l = l if same_identity(l, b) else None
        v = v if same_identity(v, b) else None
        if l is not None:
            matched["local"].add(bid)
        if v is not None:
            matched["vps"].add(bid)
        ids = {"base": bid, "local": bid if l else None, "vps": bid if v else None}
        strip = lambda r: {k: x for k, x in r.items() if k != "id"}  # noqa: E731
        if l is not None and v is not None:
            row = _merge3(table, b, l, v, prefer, report)
            if row != strip(b):
                changed_on = [s for s, r in (("local", l), ("vps", v)) if strip(r) != strip(b)]
                if strip(l) != strip(v):
                    report.updated.append(f"[{'+'.join(changed_on)}] {_label(table, row)}")
            entries.append(Entry(table, row, ids, fk_side="base"))
        elif l is None and v is None:
            continue  # deleted on both sides
        else:
            survivor_side = "local" if l is not None else "vps"
            gone_side = "vps" if survivor_side == "local" else "local"
            survivor = l if l is not None else v
            if strip(survivor) == strip(b):
                report.deleted.append(f"[{gone_side} đã xoá] {_label(table, b)}")
                entries.append(Entry(table, strip(b), ids, fk_side="base", dropped=True))
            else:
                report.conflicts.append(
                    f"{_label(table, survivor)}: {gone_side.upper()} đã xoá nhưng {survivor_side.upper()} có sửa → giữ lại"
                )
                entries.append(Entry(table, strip(survivor), ids, fk_side="base"))

    # 2) rows created since the last sync (or everything when there is no base yet)
    new_rows = {
        s: {i: r for i, r in sides[s].items() if i not in matched[s]} for s in SIDES
    }
    vps_by_id = dict(new_rows["vps"])
    vps_by_key: dict[tuple, int] = {}
    for i, r in vps_by_id.items():
        vps_by_key.setdefault(_natural_key(table, r), i)

    for lid, l in sorted(new_rows["local"].items()):
        vid = None
        cand = vps_by_id.get(lid)
        if cand is not None and same_identity(cand, l):
            vid = lid
        else:
            k = _natural_key(table, l)
            if k in vps_by_key and vps_by_key[k] in vps_by_id:
                vid = vps_by_key[k]
        if vid is not None:
            v = vps_by_id.pop(vid)
            row = _merge3(table, None, l, v, prefer, report)
            entries.append(Entry(table, row, {"base": None, "local": lid, "vps": vid}, fk_side="local"))
        else:
            row = {k: x for k, x in l.items() if k != "id"}
            entries.append(Entry(table, row, {"base": None, "local": lid, "vps": None}, fk_side="local"))
            report.added.append(f"[local→VPS] {_label(table, row)}")
    for vid, v in sorted(vps_by_id.items()):
        row = {k: x for k, x in v.items() if k != "id"}
        entries.append(Entry(table, row, {"base": None, "local": None, "vps": vid}, fk_side="vps"))
        report.added.append(f"[VPS→local] {_label(table, row)}")
    return entries


def _merge_settings(
    base: Snapshot | None, local: Snapshot, vps: Snapshot, prefer: str, report: Report
) -> dict[str, str]:
    b = base.settings if base else {}
    l, v = local.settings, vps.settings
    out: dict[str, str] = {}
    for key in sorted(set(b) | set(l) | set(v)):
        bv, lv, vv = b.get(key), l.get(key), v.get(key)
        if lv == vv:
            val = lv
        elif base is not None and lv == bv:
            val = vv
        elif base is not None and vv == bv:
            val = lv
        else:
            val = lv if prefer == "local" else vv
            if lv is None or vv is None:
                val = lv if vv is None else vv  # present on one side only: keep it
            else:
                shown = "(ẩn)" if "key" in key or "token" in key else f"local={_short(lv)}, VPS={_short(vv)}"
                report.conflicts.append(f"cài đặt '{key}' khác nhau {shown} → lấy bản {prefer.upper()}")
        if val is not None and val != bv and base is not None:
            report.updated.append(f"cài đặt '{key}'")
        if val is not None:
            out[key] = val
    return out


def _assign_ids(entries: list[Entry], start_after: int) -> None:
    """Keep ids stable: base id, else the creating side's id, else a fresh one above every seen id."""
    used: set[int] = set()
    live = [e for e in entries if not e.dropped]
    for e in live:
        if e.ids["base"] is not None:
            e.row["id"] = e.ids["base"]
            used.add(e.ids["base"])
    next_id = max([start_after, *used]) + 1
    pending = []
    for e in live:
        if e.ids["base"] is not None:
            continue
        for s in SIDES:
            cand = e.ids[s]
            if cand is not None and cand not in used:
                e.row["id"] = cand
                used.add(cand)
                break
        else:
            pending.append(e)
    for e in pending:
        while next_id in used:
            next_id += 1
        e.row["id"] = next_id
        used.add(next_id)


def merge(
    base: Snapshot | None, local: Snapshot, vps: Snapshot, prefer: str = "vps"
) -> tuple[MergedState, Report]:
    report = Report()
    if base is None:
        report.warnings.append(
            "Chưa có bản gốc của lần sync trước (data/sync/base.db): gộp 2 chiều không biết bên nào đã xoá gì, "
            "nên mọi bản ghi chỉ có ở 1 bên đều được GIỮ lại."
        )

    per_table = {t: _merge_rows(t, base, local, vps, prefer, report) for t in ROW_TABLES}

    # Map every side's parent id -> merged entry (including dropped, so they can be revived).
    parent_by: dict[str, dict[str, dict[int, Entry]]] = {}
    for parent in PARENT_TABLES:
        by: dict[str, dict[int, Entry]] = {"base": {}, "local": {}, "vps": {}}
        for e in per_table[parent]:
            for s in ("base", *SIDES):
                if e.ids[s] is not None:
                    by[s][e.ids[s]] = e
        parent_by[parent] = by

    for table in LOG_TABLES:
        for e in per_table[table]:
            if e.dropped:
                continue
            e.parents = {}  # type: ignore[attr-defined]
            for col, parent in FOREIGN_KEYS[table].items():
                pid = e.row.get(col)
                if pid is None:
                    continue
                by = parent_by[parent]
                p = by[e.fk_side].get(pid)
                if p is None and e.fk_side == "base":
                    p = by["local"].get(pid) or by["vps"].get(pid)
                if p is None:
                    if parent == "games":
                        e.dropped = True
                        report.warnings.append(
                            f"{_label(table, e.row)}: game #{pid} không còn tồn tại ở đâu → bỏ qua"
                        )
                        break
                    e.row[col] = None  # customer gone: keep the order, just unlink it
                    continue
                if p.dropped:
                    p.dropped = False
                    report.conflicts.append(
                        f"{_label(parent, p.row)} bị xoá ở 1 bên nhưng vẫn có {_label(table, e.row)} → giữ lại"
                    )
                e.parents[col] = p  # type: ignore[attr-defined]

    start_after = max(local.max_id, vps.max_id, base.max_id if base else 0)
    for table in ROW_TABLES:
        _assign_ids(per_table[table], start_after)

    # Slugs must stay unique (two different games / rulebooks may have claimed the same slug).
    for table in ("games", "translated_rules"):
        seen_slugs: set[str] = set()
        for e in sorted(per_table[table], key=lambda x: x.row.get("id", 0)):
            slug = e.row.get("slug")
            if e.dropped or not slug:
                continue
            if slug in seen_slugs:
                n = 2
                while f"{slug}-{n}" in seen_slugs:
                    n += 1
                report.warnings.append(f"{_label(table, e.row)}: trùng slug '{slug}' → đổi thành '{slug}-{n}'")
                e.row["slug"] = f"{slug}-{n}"
            seen_slugs.add(e.row["slug"])

    for table in LOG_TABLES:
        for e in per_table[table]:
            if not e.dropped:
                for col, p in e.parents.items():  # type: ignore[attr-defined]
                    e.row[col] = p.row["id"]

    state = MergedState(
        tables={t: sorted((e.row for e in per_table[t] if not e.dropped), key=lambda r: r["id"]) for t in ROW_TABLES},
        settings=_merge_settings(base, local, vps, prefer, report),
    )
    return state, report


def state_from_snapshot(snap: Snapshot) -> MergedState:
    """One side's data as-is (used by plain pull / push)."""
    return MergedState(
        tables={t: sorted((dict(r) for r in snap.tables[t].values()), key=lambda r: r["id"]) for t in ROW_TABLES},
        settings=dict(snap.settings),
    )


# --------------------------------------------------------------------------- writing


def write_state(
    db_path: Path,
    state: MergedState,
    app_dir: str,
    expect_fingerprint: str | None = None,
    check: Callable[[], None] | None = None,
) -> None:
    """Replace the synced tables of ``db_path`` with ``state`` in one transaction.

    ``app_dir`` is that machine's project folder; rulebook paths are rebuilt under it.
    When ``expect_fingerprint`` is given and the database changed since it was taken,
    nothing is written and RuntimeError is raised.
    """
    conn = sqlite3.connect(str(db_path), timeout=30, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = OFF")
        conn.execute("BEGIN IMMEDIATE")  # blocks the app's writers until we commit
        try:
            if expect_fingerprint is not None:
                conn_fp = _fingerprint_conn(conn)
                if conn_fp != expect_fingerprint:
                    raise RuntimeError("Database đã thay đổi trong lúc sync — không ghi gì, hãy chạy lại.")
            if check:
                check()
            id_of_slug = {g["slug"]: g["id"] for g in state.tables["games"]}
            missing = [t for t in ROW_TABLES if not _table_exists(conn, t)]
            if any(state.tables[t] for t in missing):
                raise RuntimeError(
                    f"Database đích chưa có bảng {', '.join(missing)} — hãy deploy code mới lên trước rồi sync."
                )
            for table in ("orders", "stock_imports", "price_changes", "stock_adjustments", "translated_rules", "games", "customers"):
                if table not in missing:
                    conn.execute(f"DELETE FROM {table}")
            for table in ("games", "customers", "translated_rules", "orders", "stock_imports", "price_changes", "stock_adjustments"):
                if table in missing:
                    continue
                cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({table})")]
                for row in state.tables[table]:
                    row = dict(row)
                    if table == "translated_rules":
                        for col in PATH_COLUMNS:
                            if row.get(col):
                                row[col] = str(PurePosixPath(app_dir) / row[col])
                    lost = [c for c in row if c not in cols and row[c] not in (None, "")]
                    if lost:
                        raise RuntimeError(
                            f"Database đích thiếu cột {table}.{', '.join(lost)} — hãy deploy code mới lên trước rồi sync."
                        )
                    use = [c for c in cols if c in row]
                    conn.execute(
                        f"INSERT INTO {table} ({', '.join(use)}) VALUES ({', '.join('?' for _ in use)})",
                        [row[c] for c in use],
                    )
            settings = dict(state.settings)
            if SHOWCASE_KEY in settings:
                ids = [str(id_of_slug[s]) for s in settings[SHOWCASE_KEY].split(",") if s in id_of_slug]
                settings[SHOWCASE_KEY] = ",".join(ids)
            conn.execute("DELETE FROM settings")
            conn.executemany("INSERT INTO settings (key, value) VALUES (?, ?)", settings.items())
            bad = conn.execute("PRAGMA foreign_key_check").fetchall()
            if bad:
                raise RuntimeError(f"Lỗi khoá ngoại sau khi gộp: {[tuple(r) for r in bad][:5]}")
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()


def _fingerprint_conn(conn: sqlite3.Connection) -> str:
    # Read through the connection that holds the write lock, so no write can slip in between.
    return _fingerprint_snapshot(_snapshot_from_conn(conn))
