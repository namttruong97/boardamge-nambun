#!/usr/bin/env python3
"""Sync shop data (database + cover images + rulebook PDFs) between this machine and the VPS.

Usage (from the project root):
    python scripts/sync_data.py                 # 2-way merge, asks before writing
    python scripts/sync_data.py --dry-run       # only show what would change
    python scripts/sync_data.py --yes           # 2-way merge without the confirmation prompt
    python scripts/sync_data.py pull            # VPS overwrites local (backup first)
    python scripts/sync_data.py push            # local overwrites VPS (backup first)

Options: --prefer vps|local  side that wins a conflict nothing else can settle (default: vps)
         --no-files          skip covers/, uploads/, outputs/

Connection settings come from environment variables or .env (never committed):
    NAMBUN_VPS_SSH=user@host
    NAMBUN_VPS_KEY=~/.ssh/id_ed25519           (optional)
    NAMBUN_VPS_DIR=/home/user/boardamge-nambun
    NAMBUN_VPS_SERVICE=boardgame-nambun        (optional, default shown)
    NAMBUN_VPS_AUTOSYNC_TIMER=nambun-autosync.timer   (optional; paused during the swap)

Safety: both databases are backed up before anything is written (data/backups/ locally and on
the VPS). The VPS app is stopped only for the few seconds it takes to swap its database, and
the local database is updated in one transaction that aborts if it changed during the sync.
The state written to both sides is saved as data/sync/base.db; the next merge uses it to tell
what each side added, edited or deleted since.
"""

from __future__ import annotations

import argparse
import os
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(Path(__file__).resolve().parent))
import db_merge  # noqa: E402

LOCAL_DB = ROOT / "data" / "nambun.db"
BASE_DB = ROOT / "data" / "sync" / "base.db"
BACKUP_DIR = ROOT / "data" / "backups"
FILE_DIRS = ("covers", "uploads", "outputs")
REMOTE_INCOMING = "data/.nambun.sync-incoming.db"


# --------------------------------------------------------------------------- config


def _load_dotenv() -> None:
    env_file = ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip("'\""))


class Config:
    def __init__(self) -> None:
        _load_dotenv()
        self.host = os.environ.get("NAMBUN_VPS_SSH", "")
        self.key = os.path.expanduser(os.environ.get("NAMBUN_VPS_KEY", ""))
        self.dir = os.environ.get("NAMBUN_VPS_DIR", "").rstrip("/")
        self.service = os.environ.get("NAMBUN_VPS_SERVICE", "boardgame-nambun")
        self.timer = os.environ.get("NAMBUN_VPS_AUTOSYNC_TIMER", "")
        if not self.host or not self.dir:
            sys.exit("Thiếu NAMBUN_VPS_SSH hoặc NAMBUN_VPS_DIR (đặt trong .env). Xem đầu file scripts/sync_data.py.")

    def ssh_args(self) -> list[str]:
        args = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
        if self.key:
            args += ["-i", self.key]
        return args


# --------------------------------------------------------------------------- remote helpers


class Remote:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg

    def run(self, command: str, check: bool = True, input_text: str | None = None) -> str:
        full = f"export LC_ALL=C.UTF-8 2>/dev/null; cd {shlex.quote(self.cfg.dir)} && {command}"
        proc = subprocess.run(
            [*self.cfg.ssh_args(), self.cfg.host, full],
            input=input_text,
            capture_output=True,
            text=True,
        )
        if check and proc.returncode != 0:
            raise RuntimeError(f"Lệnh trên VPS lỗi ({command}):\n{proc.stderr.strip()}")
        return proc.stdout

    def python(self, code: str) -> str:
        return self.run(".venv/bin/python -", input_text=code)

    def snapshot_db(self, dest: Path) -> None:
        """Consistent copy of the live VPS database (SQLite online backup), downloaded to dest."""
        remote_tmp = "/tmp/nambun-sync-snapshot.db"
        self.python(
            "import sqlite3\n"
            f"s = sqlite3.connect('data/nambun.db'); d = sqlite3.connect('{remote_tmp}')\n"
            "s.backup(d); d.close(); s.close()\n"
        )
        self.download(remote_tmp, dest)
        self.run(f"rm -f {remote_tmp}")

    def download(self, remote_path: str, dest: Path) -> None:
        subprocess.run(
            ["scp", "-q", *self._scp_key(), f"{self.cfg.host}:{remote_path}", str(dest)], check=True
        )

    def upload(self, src: Path, remote_rel: str) -> None:
        subprocess.run(
            ["scp", "-q", *self._scp_key(), str(src), f"{self.cfg.host}:{self.cfg.dir}/{remote_rel}"],
            check=True,
        )

    def _scp_key(self) -> list[str]:
        return ["-o", "BatchMode=yes", *(["-i", self.cfg.key] if self.cfg.key else [])]

    def systemctl(self, action: str, unit: str) -> None:
        if unit:
            self.run(f"sudo -n systemctl {action} {shlex.quote(unit)}")

    def is_active(self, unit: str) -> str:
        return self.run(f"systemctl is-active {shlex.quote(unit)}", check=False).strip()


# --------------------------------------------------------------------------- files


def sync_files(cfg: Config, direction: str, dry_run: bool) -> None:
    """Copy files missing on the other side. Files are named by hash/job id, so nothing is
    overwritten and nothing is deleted."""
    ssh_cmd = " ".join(shlex.quote(a) for a in cfg.ssh_args())
    legs = []
    if direction in ("both", "push"):
        legs.append(("local→VPS", lambda d: (f"{ROOT / d}/", f"{cfg.host}:{cfg.dir}/{d}/")))
    if direction in ("both", "pull"):
        legs.append(("VPS→local", lambda d: (f"{cfg.host}:{cfg.dir}/{d}/", f"{ROOT / d}/")))
    for name, paths in legs:
        for d in FILE_DIRS:
            (ROOT / d).mkdir(exist_ok=True)
            src, dst = paths(d)
            cmd = ["rsync", "-a", "--ignore-existing", "--out-format=%n", "-e", ssh_cmd, src, dst]
            if dry_run:
                cmd.insert(1, "-n")
            out = subprocess.run(cmd, capture_output=True, text=True)
            if out.returncode != 0:
                raise RuntimeError(f"rsync {d} ({name}) lỗi:\n{out.stderr.strip()}")
            files = [line for line in out.stdout.splitlines() if line and not line.endswith("/")]
            if files:
                verb = "sẽ chép" if dry_run else "đã chép"
                print(f"  {d}/ {name}: {verb} {len(files)} file")
    print("  Xong phần file." if not dry_run else "  (dry-run: chưa chép file nào)")


# --------------------------------------------------------------------------- database steps


def local_snapshot(dest: Path) -> None:
    src = sqlite3.connect(str(LOCAL_DB))
    dst = sqlite3.connect(str(dest))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def restore_local(from_db: Path) -> None:
    src = sqlite3.connect(str(from_db))
    dst = sqlite3.connect(str(LOCAL_DB), timeout=30)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def save_backups(ts: str, local_snap: Path, vps_snap: Path, remote: Remote) -> None:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    shutil.copy2(local_snap, BACKUP_DIR / f"nambun-local-{ts}.db")
    shutil.copy2(vps_snap, BACKUP_DIR / f"nambun-vps-{ts}.db")
    remote.run(f"mkdir -p data/backups && cp -p data/nambun.db data/backups/nambun-before-sync-{ts}.db")
    print(f"  Đã sao lưu: data/backups/nambun-{{local,vps}}-{ts}.db (máy này) "
          f"và data/backups/nambun-before-sync-{ts}.db (VPS)")


def install_on_vps(remote: Remote, new_db: Path) -> None:
    """Upload, verify, then atomically swap the VPS database (service must be stopped)."""
    remote.upload(new_db, REMOTE_INCOMING)
    out = remote.python(
        "import sqlite3\n"
        f"c = sqlite3.connect('{REMOTE_INCOMING}')\n"
        "print(c.execute('PRAGMA integrity_check').fetchone()[0]); c.close()\n"
    ).strip()
    if out != "ok":
        raise RuntimeError(f"File DB tải lên VPS bị lỗi (integrity_check: {out})")


def swap_on_vps(remote: Remote) -> None:
    remote.run(f"mv -f {REMOTE_INCOMING} data/nambun.db && rm -f data/nambun.db-journal")


class VpsPaused:
    """Stop the VPS auto-deploy timer and app while the database is swapped; always restart."""

    def __init__(self, remote: Remote) -> None:
        self.remote = remote
        self.cfg = remote.cfg

    def __enter__(self) -> "VpsPaused":
        print(f"  Tạm dừng {self.cfg.service} trên VPS...")
        self.remote.systemctl("stop", self.cfg.timer)
        self.remote.systemctl("stop", self.cfg.service)
        return self

    def __exit__(self, *exc) -> None:
        try:
            self.remote.systemctl("start", self.cfg.service)
        finally:
            self.remote.systemctl("start", self.cfg.timer)
        state = self.remote.is_active(self.cfg.service)
        print(f"  Đã bật lại {self.cfg.service}: {state}")
        if state != "active":
            print(f"  !!! {self.cfg.service} KHÔNG chạy — kiểm tra: sudo journalctl -u {self.cfg.service} -n 50")


def confirm(question: str) -> bool:
    try:
        return input(f"{question} [y/N] ").strip().lower() in ("y", "yes", "co", "có")
    except EOFError:
        return False


def save_base(db: Path) -> None:
    BASE_DB.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(db, BASE_DB)


# --------------------------------------------------------------------------- commands


def cmd_merge(cfg: Config, remote: Remote, args: argparse.Namespace, tmp: Path) -> None:
    base = db_merge.load_snapshot(BASE_DB) if BASE_DB.exists() else None

    print("\n[2] So sánh database (chưa ghi gì)...")
    remote.snapshot_db(tmp / "vps-preview.db")
    local_snapshot(tmp / "local-preview.db")
    state, report = db_merge.merge(
        base,
        db_merge.load_snapshot(tmp / "local-preview.db"),
        db_merge.load_snapshot(tmp / "vps-preview.db"),
        prefer=args.prefer,
    )
    print(report.render())
    in_sync = db_merge.fingerprint(tmp / "local-preview.db") == db_merge.fingerprint(tmp / "vps-preview.db")
    if in_sync:
        print("\nHai database đã giống nhau, không cần ghi.")
        if not BASE_DB.exists() and not args.dry_run:
            save_base(tmp / "vps-preview.db")
            print("Đã lưu data/sync/base.db làm mốc cho lần sau.")
        return
    if args.dry_run:
        print("\n(dry-run: chưa ghi gì)")
        return
    if not args.yes and not confirm("\nGhi kết quả gộp này vào CẢ local và VPS?"):
        print("Đã huỷ.")
        return

    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    print("\n[3] Ghi dữ liệu đã gộp...")
    with VpsPaused(remote):
        # Re-read both sides now that the VPS app is stopped, so no VPS write can be lost.
        vps_snap, local_snap = tmp / "vps.db", tmp / "local.db"
        remote.snapshot_db(vps_snap)
        local_snapshot(local_snap)
        local_fp = db_merge.fingerprint(local_snap)
        state, report = db_merge.merge(
            base, db_merge.load_snapshot(local_snap), db_merge.load_snapshot(vps_snap), prefer=args.prefer
        )
        save_backups(ts, local_snap, vps_snap, remote)

        vps_new = tmp / "vps-new.db"
        shutil.copy2(vps_snap, vps_new)
        db_merge.write_state(vps_new, state, cfg.dir)
        install_on_vps(remote, vps_new)

        db_merge.write_state(LOCAL_DB, state, str(ROOT), expect_fingerprint=local_fp)
        try:
            swap_on_vps(remote)
        except Exception:
            print("  Đổi DB trên VPS thất bại → khôi phục DB local về như trước sync.")
            restore_local(local_snap)
            raise
    save_base(vps_new)
    same = db_merge.fingerprint(LOCAL_DB) == db_merge.fingerprint(vps_new)
    print(f"  Local và VPS {'đã giống nhau ✓' if same else 'VẪN KHÁC NHAU — kiểm tra lại!'}")


def cmd_pull(cfg: Config, remote: Remote, args: argparse.Namespace, tmp: Path) -> None:
    print("\n[2] Kéo database từ VPS về (ghi đè local)...")
    vps_snap, local_snap = tmp / "vps.db", tmp / "local.db"
    remote.snapshot_db(vps_snap)
    local_snapshot(local_snap)
    _, report = db_merge.merge(None, db_merge.load_snapshot(local_snap), db_merge.load_snapshot(vps_snap))
    print("Khác biệt hiện tại (local sẽ thành giống hệt VPS):")
    print(report.render())
    if args.dry_run:
        print("\n(dry-run: chưa ghi gì)")
        return
    if not args.yes and not confirm("\nGhi đè database LOCAL bằng bản trên VPS?"):
        print("Đã huỷ.")
        return
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    shutil.copy2(local_snap, BACKUP_DIR / f"nambun-local-{ts}.db")
    print(f"  Đã sao lưu local: data/backups/nambun-local-{ts}.db")
    state = db_merge.state_from_snapshot(db_merge.load_snapshot(vps_snap))
    db_merge.write_state(LOCAL_DB, state, str(ROOT), expect_fingerprint=db_merge.fingerprint(local_snap))
    save_base(vps_snap)
    print("  Xong: local giờ giống VPS.")


def cmd_push(cfg: Config, remote: Remote, args: argparse.Namespace, tmp: Path) -> None:
    print("\n[2] Đẩy database local lên VPS (ghi đè VPS)...")
    vps_snap, local_snap = tmp / "vps.db", tmp / "local.db"
    remote.snapshot_db(vps_snap)
    local_snapshot(local_snap)
    _, report = db_merge.merge(None, db_merge.load_snapshot(local_snap), db_merge.load_snapshot(vps_snap))
    print("Khác biệt hiện tại (VPS sẽ thành giống hệt local):")
    print(report.render())
    if args.dry_run:
        print("\n(dry-run: chưa ghi gì)")
        return
    if not args.yes and not confirm("\nGhi đè database trên VPS bằng bản LOCAL?"):
        print("Đã huỷ.")
        return
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    with VpsPaused(remote):
        remote.snapshot_db(vps_snap)  # fresh copy now that the app is stopped
        save_backups(ts, local_snap, vps_snap, remote)
        vps_new = tmp / "vps-new.db"
        shutil.copy2(vps_snap, vps_new)
        db_merge.write_state(vps_new, db_merge.state_from_snapshot(db_merge.load_snapshot(local_snap)), cfg.dir)
        install_on_vps(remote, vps_new)
        swap_on_vps(remote)
    save_base(vps_new)
    print("  Xong: VPS giờ giống local.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Đồng bộ dữ liệu giữa máy này và VPS.")
    parser.add_argument("mode", nargs="?", choices=("merge", "pull", "push"), default="merge")
    parser.add_argument("--dry-run", action="store_true", help="chỉ xem trước, không ghi gì")
    parser.add_argument("--yes", "-y", action="store_true", help="không hỏi xác nhận")
    parser.add_argument("--prefer", choices=("vps", "local"), default="vps")
    parser.add_argument("--no-files", action="store_true", help="bỏ qua covers/, uploads/, outputs/")
    args = parser.parse_args()

    cfg = Config()
    remote = Remote(cfg)
    if not LOCAL_DB.exists():
        sys.exit(f"Không thấy database local: {LOCAL_DB}")
    remote.run("test -f data/nambun.db")  # fails fast on bad SSH settings / path

    print(f"Đồng bộ ({args.mode}) với {cfg.host}:{cfg.dir}" + ("  [DRY-RUN]" if args.dry_run else ""))
    if args.no_files:
        print("\n[1] Bỏ qua file (--no-files).")
    else:
        print("\n[1] Đồng bộ ảnh bìa và PDF...")
        sync_files(cfg, {"merge": "both", "pull": "pull", "push": "push"}[args.mode], args.dry_run)

    with tempfile.TemporaryDirectory(prefix="nambun-sync-") as tmp_dir:
        handler = {"merge": cmd_merge, "pull": cmd_pull, "push": cmd_push}[args.mode]
        handler(cfg, remote, args, Path(tmp_dir))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.CalledProcessError) as exc:
        sys.exit(f"\nLỖI: {exc}")
