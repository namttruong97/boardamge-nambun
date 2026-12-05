"""SQLite database setup and helpers for Boardgame Nam Bún."""

from __future__ import annotations

import re
import sqlite3
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DB_PATH: Path = BASE_DIR / "data" / "nambun.db"

DEFAULT_SETTINGS: dict[str, str] = {
    "shop_name": "Boardgame Nam Bún",
    "shop_tagline": "Cửa hàng & Không gian Boardgame",
    "facebook_page_url": "https://www.facebook.com/NamBunBoardgame",
    "messenger_username": "NamBunBoardgame",
}


def utc_now_iso() -> str:
    """Return current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()


def normalize_text(text: str) -> str:
    """Normalize Vietnamese text: remove diacritics, lowercase, collapse whitespace."""
    if not text:
        return ""
    replaced = text.replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFD", replaced)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    return " ".join(stripped.lower().split())


def slugify(text: str) -> str:
    """Create a URL-friendly slug from text."""
    norm = normalize_text(text)
    slug = re.sub(r"[^a-z0-9]+", "-", norm).strip("-")
    return slug or "boardgame"


def unique_rule_slug(conn: sqlite3.Connection, name: str, exclude_id: int | None = None) -> str:
    """Public URL id of a rulebook, from its game name: 'Catan' -> 'catan', then 'catan-2', ..."""
    base = slugify(name)
    candidate, n = base, 2
    while conn.execute(
        "SELECT 1 FROM translated_rules WHERE slug = ? AND id IS NOT ?", (candidate, exclude_id)
    ).fetchone():
        candidate = f"{base}-{n}"
        n += 1
    return candidate


def get_connection(db_path: Path | None = None) -> sqlite3.Connection:
    """Open a SQLite connection with Row factory and foreign keys enabled."""
    target = db_path or DB_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def _migrate(conn: sqlite3.Connection) -> None:
    """Add columns introduced after the first release to existing databases."""
    game_columns = {row["name"] for row in conn.execute("PRAGMA table_info(games)")}
    if "incoming" not in game_columns:
        # Pre-order stock that is on its way (shown as "Đang về"); incoming_eta is free text, e.g. "tháng 12".
        conn.execute("ALTER TABLE games ADD COLUMN incoming INTEGER NOT NULL DEFAULT 0")
    if "incoming_eta" not in game_columns:
        conn.execute("ALTER TABLE games ADD COLUMN incoming_eta TEXT NOT NULL DEFAULT ''")

    order_columns = {row["name"] for row in conn.execute("PRAGMA table_info(orders)")}
    if "order_code" not in order_columns:
        # Groups order lines bought together (one customer, one checkout, many games).
        # Empty for orders recorded before multi-game orders existed: each row is its own order.
        conn.execute("ALTER TABLE orders ADD COLUMN order_code TEXT NOT NULL DEFAULT ''")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_orders_order_code ON orders(order_code)")
    if "customer_id" not in order_columns:
        # Link to the customers table (NULL for orders recorded before customers existed).
        conn.execute(
            "ALTER TABLE orders ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL"
        )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id)")

    if "language" not in game_columns:
        # Language of the game's components/rules: en (default) | zh | fr | de | it.
        conn.execute("ALTER TABLE games ADD COLUMN language TEXT NOT NULL DEFAULT 'en'")
    if "member_price" not in game_columns:
        # Price for members, set by hand per game. NULL = not offered to members (hidden from their list).
        conn.execute("ALTER TABLE games ADD COLUMN member_price REAL")

    customer_columns = {row["name"] for row in conn.execute("PRAGMA table_info(customers)")}
    if "is_member" not in customer_columns:
        # Membership (members will get member prices later); member_since = when they joined.
        conn.execute("ALTER TABLE customers ADD COLUMN is_member INTEGER NOT NULL DEFAULT 0")
    if "member_since" not in customer_columns:
        conn.execute("ALTER TABLE customers ADD COLUMN member_since TEXT")
    if "member_code" not in customer_columns:
        # Login code: day of birth (2 digits) + last 4 phone digits. NULL = no birthday yet.
        conn.execute("ALTER TABLE customers ADD COLUMN member_code TEXT")
    if "birthday" not in customer_columns:
        conn.execute("ALTER TABLE customers ADD COLUMN birthday TEXT")  # YYYY-MM-DD
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_member_code "
        "ON customers(member_code) WHERE member_code IS NOT NULL"
    )

    rule_columns = {row["name"] for row in conn.execute("PRAGMA table_info(translated_rules)")}
    if "translator" not in rule_columns:
        # Who translated the rulebook (a person, for imported manual translations); empty for AI jobs.
        conn.execute("ALTER TABLE translated_rules ADD COLUMN translator TEXT NOT NULL DEFAULT ''")
    if "slug" not in rule_columns:
        # Public URLs use the slug, not the sequential id, so rulebooks cannot be found by counting.
        conn.execute("ALTER TABLE translated_rules ADD COLUMN slug TEXT")
    for row in conn.execute("SELECT id, game_name FROM translated_rules WHERE slug IS NULL OR slug = '' ORDER BY id").fetchall():
        conn.execute(
            "UPDATE translated_rules SET slug = ? WHERE id = ?",
            (unique_rule_slug(conn, row["game_name"], exclude_id=row["id"]), row["id"]),
        )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_translated_rules_slug ON translated_rules(slug) WHERE slug IS NOT NULL"
    )


def init_db(db_path: Path | None = None) -> None:
    """Create all tables and seed default settings if missing."""
    conn = get_connection(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS games (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                slug TEXT NOT NULL UNIQUE,
                condition TEXT NOT NULL DEFAULT 'new' CHECK(condition IN ('new', 'used')),
                category TEXT NOT NULL DEFAULT '',
                players TEXT NOT NULL DEFAULT '',
                playtime TEXT NOT NULL DEFAULT '',
                price REAL NOT NULL DEFAULT 0,
                import_price REAL NOT NULL DEFAULT 0,
                stock INTEGER NOT NULL DEFAULT 0,
                image_url TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                bgg_url TEXT NOT NULL DEFAULT '',
                bgg_rating REAL,
                bgg_weight REAL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS stock_imports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
                quantity INTEGER NOT NULL,
                unit_cost REAL NOT NULL DEFAULT 0,
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
                buyer_name TEXT NOT NULL,
                buyer_contact TEXT NOT NULL DEFAULT '',
                quantity INTEGER NOT NULL,
                sale_price REAL NOT NULL,
                cost_price REAL NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS customers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                phone TEXT NOT NULL UNIQUE,
                facebook_url TEXT NOT NULL DEFAULT '',
                address TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS price_changes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
                old_price REAL NOT NULL,
                new_price REAL NOT NULL,
                old_member_price REAL,
                new_member_price REAL,
                reason TEXT NOT NULL DEFAULT 'manual',  -- 'manual' (edit form) | 'slow_stock' (suggested discount)
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_price_changes_game ON price_changes(game_id);

            CREATE TABLE IF NOT EXISTS stock_adjustments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
                previous_stock INTEGER NOT NULL,
                counted_stock INTEGER NOT NULL,
                difference INTEGER NOT NULL,         -- counted - previous (negative = units missing)
                unit_cost REAL NOT NULL DEFAULT 0,   -- import price at the time, to value the loss
                reason TEXT NOT NULL DEFAULT 'other', -- lost | damaged | gift | demo | miscount | other
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_stock_adjustments_game ON stock_adjustments(game_id);

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS translation_uploads (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ip TEXT NOT NULL,
                day TEXT NOT NULL,
                job_id TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_translation_uploads_ip_day ON translation_uploads(ip, day);

            CREATE TABLE IF NOT EXISTS translated_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                game_name TEXT NOT NULL,
                normalized_name TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
                file_hash TEXT NOT NULL,
                original_filename TEXT NOT NULL,
                provider TEXT NOT NULL DEFAULT '',
                input_path TEXT NOT NULL,
                output_path TEXT NOT NULL,
                page_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                reviewed_at TEXT
            );
            """
        )
        _migrate(conn)
        for key, value in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
                (key, value),
            )
        conn.commit()
    finally:
        conn.close()
