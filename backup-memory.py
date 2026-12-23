#!/usr/bin/env python3
"""WAL-safe online backup script for workspace-memory SQLite databases.

Designed for unattended host crontab execution using Python 3 standard library only:
- Uses sqlite3.Connection.backup() so live WAL-mode databases are copied safely.
- Verifies every backup copy with PRAGMA quick_check before publishing.
- Stages into a temporary directory and atomically renames on success.
- Enforces 0700/0600 permissions to protect private.sqlite.
- Prunes old snapshots by age while always keeping at least --min-keep snapshots.
"""

from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

SNAPSHOT_DIR_RE = re.compile(r"^\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?$")
SPACES = ("shared", "private")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Online WAL-safe backup for .memory-db SQLite spaces."
    )
    parser.add_argument(
        "--root",
        required=True,
        type=Path,
        help="Workspace root directory containing .memory-db/",
    )
    parser.add_argument(
        "--dest",
        required=True,
        type=Path,
        help="Backup destination directory (should be outside the workspace).",
    )
    parser.add_argument(
        "--space",
        choices=("shared", "private", "both"),
        default="both",
        help="Which memory space(s) to back up (default: both).",
    )
    parser.add_argument(
        "--keep-days",
        type=int,
        default=30,
        help="Delete snapshots older than this many days; 0 disables pruning (default: 30).",
    )
    parser.add_argument(
        "--min-keep",
        type=int,
        default=7,
        help="Always retain at least this many newest snapshots when pruning (default: 7).",
    )
    parser.add_argument(
        "--no-compress",
        action="store_true",
        help="Keep raw .sqlite files instead of gzip-compressing backups.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=15.0,
        help="SQLite busy timeout in seconds (default: 15.0).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print planned actions without writing or deleting any files.",
    )
    return parser.parse_args(argv)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_safe_paths(root: Path, dest: Path) -> tuple[Path, Path]:
    root_resolved = root.expanduser().resolve()
    db_dir = root_resolved / ".memory-db"
    if not db_dir.is_dir():
        raise SystemExit(f"error: memory database directory not found: {db_dir}")

    dest_resolved = dest.expanduser().resolve()
    try:
        dest_resolved.relative_to(db_dir)
    except ValueError:
        pass
    else:
        raise SystemExit(
            f"error: --dest ({dest_resolved}) must not be inside {db_dir}"
        )
    return db_dir, dest_resolved


def backup_one_space(
    src_path: Path,
    staging_dir: Path,
    space: str,
    *,
    timeout: float,
    compress: bool,
) -> dict[str, object]:
    raw_dst = staging_dir / f"{space}.sqlite"

    # Open source normally (read-only backup calls do not write to source, while
    # allowing SQLite to read/map WAL + SHM cleanly without mode=ro WAL pitfalls).
    src_conn = sqlite3.connect(str(src_path), timeout=timeout)
    try:
        src_conn.execute(f"PRAGMA busy_timeout = {int(timeout * 1000)}")
        dst_conn = sqlite3.connect(str(raw_dst))
        try:
            src_conn.backup(dst_conn, pages=256, sleep=0.05)
            dst_conn.execute("PRAGMA journal_mode = DELETE")
            dst_conn.commit()
        finally:
            dst_conn.close()
    finally:
        src_conn.close()

    for suffix in ("-wal", "-shm"):
        sidecar = staging_dir / f"{space}.sqlite{suffix}"
        if sidecar.exists():
            sidecar.unlink()

    os.chmod(raw_dst, 0o600)

    # Verify the standalone backup copy before accepting it.
    verify_conn = sqlite3.connect(f"{raw_dst.resolve().as_uri()}?mode=ro", uri=True)
    try:
        quick_check = verify_conn.execute("PRAGMA quick_check").fetchall()
        page_count = verify_conn.execute("PRAGMA page_count").fetchone()[0]
    finally:
        verify_conn.close()

    if quick_check != [("ok",)]:
        raise RuntimeError(
            f"{space}.sqlite backup failed PRAGMA quick_check: {quick_check}"
        )

    raw_size = raw_dst.stat().st_size
    if compress:
        gz_dst = staging_dir / f"{space}.sqlite.gz"
        with raw_dst.open("rb") as src_fh, gzip.open(
            gz_dst, "wb", compresslevel=6
        ) as gz_fh:
            shutil.copyfileobj(src_fh, gz_fh, length=1024 * 1024)
        os.chmod(gz_dst, 0o600)
        raw_dst.unlink()
        final_path = gz_dst
    else:
        final_path = raw_dst

    return {
        "space": space,
        "file": final_path.name,
        "compressed": compress,
        "raw_bytes": raw_size,
        "stored_bytes": final_path.stat().st_size,
        "page_count": page_count,
        "quick_check": "ok",
        "sha256": sha256_file(final_path),
    }


def choose_snapshot_dir(dest_dir: Path, now_local: dt.datetime) -> Path:
    base = now_local.strftime("%Y-%m-%d_%H%M%S")
    candidate = dest_dir / base
    suffix = 1
    while candidate.exists():
        candidate = dest_dir / f"{base}-{suffix}"
        suffix += 1
    return candidate


def parse_snapshot_time(name: str) -> dt.datetime | None:
    if not SNAPSHOT_DIR_RE.match(name):
        return None
    stamp = name.split("-", 3)[:3]
    ts_part = "-".join(stamp)  # YYYY-MM-DD_HHMMSS
    try:
        return dt.datetime.strptime(ts_part, "%Y-%m-%d_%H%M%S")
    except ValueError:
        return None


def prune_snapshots(
    dest_dir: Path,
    now_local: dt.datetime,
    *,
    keep_days: int,
    min_keep: int,
    dry_run: bool,
) -> list[str]:
    if keep_days <= 0:
        return []

    snapshots: list[tuple[dt.datetime, Path]] = []
    for entry in dest_dir.iterdir():
        if not entry.is_dir():
            continue
        parsed = parse_snapshot_time(entry.name)
        if parsed is not None:
            snapshots.append((parsed, entry))

    # Sort newest first.
    snapshots.sort(key=lambda item: (item[0], item[1].name), reverse=True)
    cutoff = now_local.replace(tzinfo=None) - dt.timedelta(days=keep_days)

    removed: list[str] = []
    for idx, (snap_time, snap_path) in enumerate(snapshots):
        if idx < max(min_keep, 0):
            continue
        if snap_time < cutoff:
            removed.append(snap_path.name)
            if not dry_run:
                shutil.rmtree(snap_path)
    return removed


def main(argv: list[str]) -> int:
    os.umask(0o077)
    args = parse_args(argv)
    db_dir, dest_dir = ensure_safe_paths(args.root, args.dest)

    target_spaces = SPACES if args.space == "both" else (args.space,)
    existing_sources = [
        (space, db_dir / f"{space}.sqlite")
        for space in target_spaces
        if (db_dir / f"{space}.sqlite").is_file()
    ]
    if not existing_sources:
        raise SystemExit(
            f"error: no matching SQLite databases found in {db_dir} for space={args.space}"
        )

    now_local = dt.datetime.now().astimezone()
    now_utc = now_local.astimezone(dt.timezone.utc)

    if args.dry_run:
        print(f"[dry-run] source: {db_dir}")
        print(f"[dry-run] dest:   {dest_dir}")
        for space, src in existing_sources:
            ext = ".sqlite" if args.no_compress else ".sqlite.gz"
            print(
                f"[dry-run] would back up {src.name} ({src.stat().st_size} bytes) -> {space}{ext}"
            )
        if dest_dir.is_dir():
            would_prune = prune_snapshots(
                dest_dir,
                now_local,
                keep_days=args.keep_days,
                min_keep=args.min_keep,
                dry_run=True,
            )
            print(f"[dry-run] would prune: {would_prune or 'none'}")
        return 0

    dest_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(dest_dir, 0o700)

    lock_path = dest_dir / ".backup.lock"
    with lock_path.open("w") as lock_fh:
        os.chmod(lock_path, 0o600)
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("backup already in progress; exiting.", file=sys.stderr)
            return 0

        staging_dir = Path(
            tempfile.mkdtemp(prefix=".staging-", dir=str(dest_dir))
        )
        os.chmod(staging_dir, 0o700)
        try:
            entries = []
            for space, src_path in existing_sources:
                entries.append(
                    backup_one_space(
                        src_path,
                        staging_dir,
                        space,
                        timeout=args.timeout,
                        compress=not args.no_compress,
                    )
                )

            manifest = {
                "created_at_local": now_local.isoformat(timespec="seconds"),
                "created_at_utc": now_utc.isoformat(timespec="seconds"),
                "spaces": entries,
            }
            manifest_path = staging_dir / "manifest.json"
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            os.chmod(manifest_path, 0o600)

            final_dir = choose_snapshot_dir(dest_dir, now_local)
            os.replace(staging_dir, final_dir)
        except Exception:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

        pruned = prune_snapshots(
            dest_dir,
            now_local,
            keep_days=args.keep_days,
            min_keep=args.min_keep,
            dry_run=False,
        )

    summary = ", ".join(
        f"{item['file']} ({item['stored_bytes'] / (1024 * 1024):.2f} MiB)"
        for item in entries
    )
    print(f"[{now_local.strftime('%Y-%m-%d %H:%M:%S')}] OK -> {final_dir.name}: {summary}")
    if pruned:
        print(f"pruned {len(pruned)} old snapshot(s): {', '.join(pruned)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
