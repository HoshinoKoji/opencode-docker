#!/usr/bin/env python3
"""Hippocampus short-term memory encoder & nightly sleep replay for workspace-memory.

Implements a two-stage biologically inspired memory loop on top of workspace-memory:
1. `encode` (wake phase): Incrementally scans top-level Antigravity CLI (`agy`)
   conversations, invokes Hydrogen (`gemini-4-hydrogen-medium`) via `agy -p`
   (subscription OAuth, zero extra API keys), and updates a bounded rolling
   short-term buffer stored as `topic-short-term.md` via `memory.sh topic-upsert`.
2. `replay` (sleep phase): Optionally triggers `backup-memory.py` first, then
   consolidates BOTH the short-term buffer AND recent session records written
   to `.memory-db/` (including OpenCode sessions across containers) into
   long-term `MEMORY.md` via targeted section edits using the primary model
   (`gemini-4-neon-high`), prunes expired/consolidated buffer items, and writes
   an auditable unified diff dream log.
3. `status`: Prints current buffer counts, watermarks, and latest dream logs.

Design invariants:
- Pure Python 3 standard library only (zero third-party dependencies).
- All memory reads/writes go strictly through `memory.sh` (revision-checked).
- Headless `agy -p` runs in an isolated empty cwd and cleans up its temporary
  conversation ID via `agy conversations clean --yes <id>` in a finally block.
- Enforces 0700/0600 permissions on local state and logs to protect private data.
"""

from __future__ import annotations

import argparse
import datetime as dt
import difflib
import fcntl
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

SPACES = ("shared", "private")
SHORT_TERM_SLUG = "short-term"
SHORT_TERM_FILENAME = f"topic-{SHORT_TERM_SLUG}.md"

DEFAULT_ENCODE_MODEL = "gemini-4-hydrogen-medium"
DEFAULT_REPLAY_MODEL = "gemini-4-neon-high"
DEFAULT_TIMEZONE = "Asia/Shanghai"
DEFAULT_CONFIG_FILENAME = "memory-hippocampus.json"
DEFAULT_CONFIG: dict[str, Any] = {
    "encode_model": DEFAULT_ENCODE_MODEL,
    "replay_model": DEFAULT_REPLAY_MODEL,
    "timezone": DEFAULT_TIMEZONE,
    "shared_workspaces": ["combandit"],
    "idle_minutes": 10,
    "encode_lookback_hours": 48,
    "replay_lookback_days": 2,
    "max_days": 7,
    "max_items": 18,
    "max_conversations": 6,
    "max_records": 10,
    "encode_timeout": 120,
    "replay_timeout": 600,
}
DEFAULT_AGY_DIR = Path.home() / ".gemini" / "antigravity-cli"
DEFAULT_STATE_DIR = Path.home() / ".local" / "state" / "memory-hippocampus"
DEFAULT_RUNNER_DIR = Path(tempfile.gettempdir()) / "memory-hippocampus-runner"

USER_REQUEST_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
INDEX_LINE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})\s*\|\s*(\d{4}-\d{2}-\d{2}-[^|\s]+\.md)\s*\|")
DO_NOT_RECORD_RE = re.compile(
    r"(?:不要记录|别记录|别记进记忆|不要记进记忆|不记进记忆|不用记录|do\s+not\s+record|don't\s+record)",
    re.IGNORECASE,
)

ENCODE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "actions": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "op": {"type": "string", "enum": ["add", "touch"]},
                    "id": {"type": "string"},
                    "tag": {"type": "string"},
                    "text": {"type": "string"},
                    "salience": {"type": "string", "enum": ["low", "medium", "high"]},
                },
                "required": ["op", "tag", "text", "salience"],
                "additionalProperties": False,
            },
        },
        "note": {"type": "string"},
    },
    "required": ["actions"],
    "additionalProperties": False,
}

REPLAY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "memory_edits": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "section": {"type": "string"},
                    "content": {"type": "string"},
                    "reason": {"type": "string"},
                },
                "required": ["section", "content", "reason"],
                "additionalProperties": False,
            },
        },
        "prune_ids": {
            "type": "array",
            "items": {"type": "string"},
        },
        "dream_summary": {"type": "string"},
    },
    "required": ["memory_edits", "prune_ids", "dream_summary"],
    "additionalProperties": False,
}


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def local_now(tz: dt.tzinfo | None = None) -> dt.datetime:
    if tz is not None:
        return utc_now().astimezone(tz)
    return dt.datetime.now().astimezone()


UTC_OFFSET_RE = re.compile(r"^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$", re.IGNORECASE)


def resolve_timezone(tz_name: str | None) -> dt.tzinfo:
    """Resolve an IANA timezone name (e.g. 'Asia/Shanghai'), fixed UTC offset, or 'local'."""
    if not tz_name or tz_name.strip().lower() in {"local", "system"}:
        return dt.datetime.now().astimezone().tzinfo or dt.timezone.utc
    raw = tz_name.strip()
    if raw.upper() in {"UTC", "GMT", "Z"}:
        return dt.timezone.utc
    m = UTC_OFFSET_RE.match(raw)
    if m:
        sign_str, hours_str, mins_str = m.groups()
        hours = int(hours_str)
        mins = int(mins_str or 0)
        if hours > 23 or mins > 59:
            raise SystemExit(f"error: invalid UTC offset timezone: {tz_name!r}")
        delta = dt.timedelta(hours=hours, minutes=mins)
        if sign_str == "-":
            delta = -delta
        return dt.timezone(delta)
    try:
        return ZoneInfo(raw)
    except ZoneInfoNotFoundError as exc:
        raise SystemExit(f"error: unknown timezone: {tz_name!r}") from exc


def format_tz_label(tz: dt.tzinfo, ref: dt.datetime | None = None) -> str:
    """Format a concise offset label such as 'UTC+8', 'UTC', or 'UTC+5:30'."""
    sample = (ref or utc_now()).astimezone(tz)
    offset = sample.utcoffset()
    if offset is None or offset == dt.timedelta(0):
        return "UTC"
    total_minutes = int(offset.total_seconds() // 60)
    sign = "+" if total_minutes >= 0 else "-"
    abs_mins = abs(total_minutes)
    hours, mins = divmod(abs_mins, 60)
    if mins == 0:
        return f"UTC{sign}{hours}"
    return f"UTC{sign}{hours}:{mins:02d}"


def format_item_timestamp(iso_str: str | None, tz: dt.tzinfo, *, include_year: bool = False) -> str:
    parsed = parse_iso(iso_str)
    if parsed is None:
        raw = str(iso_str or "").strip()
        return raw[:16] if raw else "recent"
    local_dt = parsed.astimezone(tz)
    return local_dt.strftime("%Y-%m-%d %H:%M" if include_year else "%m-%d %H:%M")


def item_local_date(iso_str: str | None, tz: dt.tzinfo) -> str:
    parsed = parse_iso(iso_str)
    if parsed is None:
        return str(iso_str or "")[:10]
    return parsed.astimezone(tz).strftime("%Y-%m-%d")


def item_sort_epoch(iso_str: str | None) -> float:
    parsed = parse_iso(iso_str)
    return parsed.timestamp() if parsed is not None else float("-inf")


def resolve_event_timestamps(
    turns: list[dict[str, Any]],
    fallback_dt: dt.datetime,
) -> tuple[dt.datetime, dt.datetime]:
    """Extract (first_event_dt, last_event_dt) in UTC from transcript turns, with fallback."""
    parsed_times = [parsed.astimezone(dt.timezone.utc) for t in turns if (parsed := parse_iso(t.get("time"))) is not None]
    if parsed_times:
        return min(parsed_times), max(parsed_times)
    fb_utc = fallback_dt.astimezone(dt.timezone.utc)
    return fb_utc, fb_utc


def parse_iso(ts: str | None) -> dt.datetime | None:
    if not ts:
        return None
    raw = ts.strip()
    # Handle Go/SQLite timestamps like "2026-12-24 13:01:21.435980864+00:00"
    raw = raw.replace(" ", "T", 1)
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$", raw)
    if m:
        base, frac, tz = m.groups()
        frac_norm = f".{frac[:6]}" if frac else ""
        raw = f"{base}{frac_norm}{tz or '+00:00'}"
    try:
        parsed = dt.datetime.fromisoformat(raw)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def ensure_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


def read_json(path: Path, default: Any) -> Any:
    if not path.is_file():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def write_json_atomic(path: Path, data: Any) -> None:
    ensure_private_dir(path.parent)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.replace(tmp_name, path)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def load_config(root: Path, explicit_config: Path | None = None) -> tuple[dict[str, Any], Path | None]:
    """Load configuration with precedence: explicit --config > <root>/memory-hippocampus.json > defaults."""
    cfg = dict(DEFAULT_CONFIG)
    cfg["shared_workspaces"] = list(DEFAULT_CONFIG["shared_workspaces"])
    if explicit_config is not None:
        cfg_path = explicit_config.expanduser().resolve()
        if not cfg_path.is_file():
            raise SystemExit(f"error: config file not found: {cfg_path}")
    else:
        default_path = root.expanduser().resolve() / DEFAULT_CONFIG_FILENAME
        cfg_path = default_path if default_path.is_file() else None
    if cfg_path is not None:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise SystemExit(f"error: config file must be a JSON object: {cfg_path}")
        unknown = sorted(set(raw.keys()) - set(DEFAULT_CONFIG.keys()))
        if unknown:
            raise SystemExit(f"error: unknown config key(s) in {cfg_path}: {', '.join(unknown)}")
        cfg.update(raw)
    return cfg, cfg_path


def resolve_option(cli_val: Any, cfg: dict[str, Any], key: str) -> Any:
    return cfg[key] if cli_val is None else cli_val


def run_memory_cli(
    root: Path,
    args: list[str],
    *,
    input_obj: dict[str, Any] | None = None,
    allow_error: bool = False,
) -> dict[str, Any]:
    script = root / "memory.sh"
    if not script.is_file():
        raise RuntimeError(f"memory.sh not found at {script}")
    cmd = [str(script), *args, "--root", str(root)]
    stdin_text = json.dumps(input_obj, ensure_ascii=False) if input_obj is not None else None
    proc = subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        if allow_error:
            return {"_error": True, "returncode": proc.returncode, "stderr": proc.stderr.strip()}
        raise RuntimeError(f"memory.sh {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip()}")
    return json.loads(proc.stdout) if proc.stdout.strip() else {}


def read_full_memory_doc(root: Path, space: str, name: str) -> tuple[str | None, str | None, dict[str, Any] | None]:
    """Read all pages of a document via memory.sh. Returns (full_text, revision, metadata)."""
    offset = 0
    chunks: list[str] = []
    rev: str | None = None
    meta: dict[str, Any] | None = None
    while True:
        res = run_memory_cli(
            root,
            ["read", name, "--space", space, "--offset", str(offset), "--limit", "16000"],
            allow_error=True,
        )
        if res.get("_error"):
            if offset == 0:
                return None, None, None
            raise RuntimeError(f"Failed reading page at offset {offset} for {space}/{name}: {res.get('stderr')}")
        results = res.get("results") or []
        if not results:
            return None, None, None
        page = results[0]
        text = page.get("text", "")
        page_meta = page.get("metadata")
        if offset == 0 and page_meta is None and not text:
            return None, None, None
        chunks.append(text)
        rev = page.get("revision") or rev
        meta = page_meta or meta
        if not page.get("truncated"):
            break
        if not text:
            break
        offset += len(text)
    return "".join(chunks), rev, meta


def parse_h2_sections(markdown_body: str) -> dict[str, str]:
    """Split a Markdown body into a mapping of exact level-2 heading title -> full section text."""
    lines = markdown_body.splitlines(keepends=True)
    sections: dict[str, str] = {}
    current_title: str | None = None
    buf: list[str] = []
    in_fence = False
    for line in lines:
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
        if not in_fence and re.match(r"^##\s+\S", line):
            if current_title is not None:
                sections[current_title] = "".join(buf).rstrip("\n")
            current_title = line[2:].strip()
            buf = [line]
        elif not in_fence and re.match(r"^#\s+\S", line) and current_title is not None:
            sections[current_title] = "".join(buf).rstrip("\n")
            current_title = None
            buf = []
        elif current_title is not None:
            buf.append(line)
    if current_title is not None:
        sections[current_title] = "".join(buf).rstrip("\n")
    return sections


def extract_json_payload(raw_response: str) -> dict[str, Any]:
    text = raw_response.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            return json.loads(text[start : end + 1])
        raise


def parse_agy_stream_output(raw_stdout: str) -> tuple[dict[str, Any] | None, str | None]:
    """Parse NDJSON output from `agy --input-format stream-json --output-format stream-json`.

    Returns (result_payload, conversation_id). Also tolerates single-object `--output-format json`.
    """
    conv_id: str | None = None
    result_obj: dict[str, Any] | None = None
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        if isinstance(obj.get("conversation_id"), str) and obj["conversation_id"]:
            conv_id = obj["conversation_id"]
        if obj.get("event") == "result" and isinstance(obj.get("result"), dict):
            result_obj = obj["result"]
            if isinstance(result_obj.get("conversation_id"), str) and result_obj["conversation_id"]:
                conv_id = result_obj["conversation_id"]
        elif "status" in obj and ("response" in obj or "structured_output" in obj):
            result_obj = obj
    return result_obj, conv_id


def call_agy_json(
    prompt: str,
    *,
    model: str,
    schema: dict[str, Any],
    timeout_seconds: int = 180,
    cleanup: bool = True,
) -> tuple[dict[str, Any], str | None]:
    """Run headless `agy` via stream-json stdin in an isolated empty cwd and clean up its temp conversation."""
    DEFAULT_RUNNER_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    cmd = [
        "agy",
        "--print",
        "",
        "--model",
        model,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--json-schema",
        json.dumps(schema, ensure_ascii=False),
        "--disable-slash-commands",
        "--print-timeout",
        f"{timeout_seconds}s",
    ]
    stream_input = (
        json.dumps(
            {"event": "user", "message": {"role": "user", "content": prompt}},
            ensure_ascii=False,
        )
        + "\n"
    )
    conv_id: str | None = None
    try:
        try:
            proc = subprocess.run(
                cmd,
                input=stream_input,
                cwd=str(DEFAULT_RUNNER_DIR),
                capture_output=True,
                text=True,
                timeout=timeout_seconds + 30,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            partial_out = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
            _, conv_id = parse_agy_stream_output(partial_out)
            raise RuntimeError(f"agy stream-json timed out after {timeout_seconds + 30}s") from exc

        result_obj, conv_id = parse_agy_stream_output(proc.stdout)
        if proc.returncode != 0:
            err_detail = (
                (result_obj or {}).get("error")
                or proc.stderr.strip()
                or proc.stdout.strip()[:400]
            )
            raise RuntimeError(f"agy stream-json failed (exit {proc.returncode}): {err_detail}")
        if result_obj is None:
            raise RuntimeError(f"agy stream-json produced no result event: {proc.stdout.strip()[:400]}")
        if result_obj.get("status") != "SUCCESS":
            err_detail = result_obj.get("error") or result_obj.get("status")
            raise RuntimeError(f"agy stream-json returned non-SUCCESS status ({result_obj.get('status')}): {err_detail}")
        structured = result_obj.get("structured_output")
        if isinstance(structured, dict):
            return structured, conv_id
        response_text = str(result_obj.get("response", ""))
        return extract_json_payload(response_text), conv_id
    finally:
        if cleanup and conv_id:
            subprocess.run(
                ["agy", "conversations", "clean", "--yes", conv_id],
                cwd=str(DEFAULT_RUNNER_DIR),
                capture_output=True,
                text=True,
                check=False,
            )


def route_workspace_to_space(workspace_uris_json: str, shared_patterns: list[str]) -> str:
    try:
        uris = json.loads(workspace_uris_json) if workspace_uris_json else []
    except json.JSONDecodeError:
        uris = [workspace_uris_json]
    joined = " ".join(str(u) for u in uris).lower()
    if str(DEFAULT_RUNNER_DIR).lower() in joined:
        return "ignore"
    for pat in shared_patterns:
        if pat and pat.lower() in joined:
            return "shared"
    return "private"


def read_transcript_delta(
    agy_dir: Path,
    conversation_id: str,
    after_step: int,
    *,
    max_chars: int = 12000,
) -> tuple[list[dict[str, Any]], int, bool]:
    """Read new explicit user/assistant turns from transcript.jsonl after `after_step`.

    Returns (turns, max_step_seen, has_do_not_record_flag).
    """
    transcript = agy_dir / "brain" / conversation_id / ".system_generated" / "logs" / "transcript.jsonl"
    if not transcript.is_file():
        return [], after_step, False

    turns: list[dict[str, Any]] = []
    max_step = after_step
    do_not_record = False
    with transcript.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            step = ev.get("step_index")
            if not isinstance(step, int):
                continue
            if step > max_step:
                max_step = step
            if step <= after_step:
                continue

            source = ev.get("source")
            ev_type = ev.get("type")
            content = ev.get("content")
            if not isinstance(content, str) or not content.strip():
                continue

            if source == "USER_EXPLICIT" and ev_type == "USER_INPUT":
                m = USER_REQUEST_RE.search(content)
                user_text = m.group(1).strip() if m else content.strip()
                has_image = "The user has uploaded" in content
                if has_image and not user_text:
                    user_text = "[用户发送了图片]"
                elif has_image:
                    user_text = f"{user_text} [附图片]"
                if DO_NOT_RECORD_RE.search(user_text):
                    do_not_record = True
                turns.append(
                    {
                        "role": "user",
                        "step": step,
                        "time": ev.get("created_at", ""),
                        "text": user_text[:1200],
                    }
                )
            elif source == "MODEL" and ev_type == "PLANNER_RESPONSE":
                # Strip long fenced code blocks so short-term encoding focuses on conversational gist.
                cleaned = re.sub(r"```[\s\S]*?```", "[代码块省略]", content).strip()
                if cleaned:
                    turns.append(
                        {
                            "role": "assistant",
                            "step": step,
                            "time": ev.get("created_at", ""),
                            "text": cleaned[:1000],
                        }
                    )

    # Keep the most recent turns within budget.
    kept: list[dict[str, Any]] = []
    total = 0
    for turn in reversed(turns):
        cost = len(turn["text"]) + 32
        if total + cost > max_chars and kept:
            break
        kept.append(turn)
        total += cost
    kept.reverse()
    return kept, max_step, do_not_record


def render_short_term_markdown(
    items: list[dict[str, Any]],
    *,
    space: str,
    max_chars: int = 2200,
    tz: dt.tzinfo | None = None,
) -> str:
    """Render rolling short-term pool items as concise, readable Markdown."""
    display_tz = tz if tz is not None else resolve_timezone(DEFAULT_TIMEZONE)
    if not items:
        return f"# Short-Term Memory Buffer ({space})\n\n（当前无活跃短时记忆条目）\n"
    ordered = sorted(
        items,
        key=lambda x: (item_sort_epoch(x.get("last_seen")), int(x.get("hits", 1)), x.get("id", "")),
        reverse=True,
    )
    tz_label = format_tz_label(display_tz)
    lines = [
        f"# Short-Term Memory Buffer ({space})",
        "",
        f"近期 7 天滚动工作记忆缓冲（{tz_label}，供跨会话自然衔接，随时间自动淘汰或经夜间 Replay 合并进长期记忆）：",
        "",
    ]
    total = sum(len(line) + 1 for line in lines)
    for item in ordered:
        ts_label = format_item_timestamp(item.get("last_seen"), display_tz)
        hits = int(item.get("hits", 1))
        hit_badge = f" ×{hits}" if hits > 1 else ""
        tag = str(item.get("tag", "note")).strip()
        text = " ".join(str(item.get("text", "")).split())
        entry_line = f"- [{ts_label}{hit_badge}] **{tag}**：{text}"
        if total + len(entry_line) + 1 > max_chars:
            break
        lines.append(entry_line)
        total += len(entry_line) + 1
    return "\n".join(lines) + "\n"


def prune_pool_items(
    items: list[dict[str, Any]],
    *,
    now: dt.datetime,
    max_days: int,
    max_items: int,
    explicit_prune_ids: set[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    prune_ids = explicit_prune_ids or set()
    cutoff = now - dt.timedelta(days=max_days)
    kept: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []
    for item in items:
        item_id = str(item.get("id", ""))
        if item_id in prune_ids:
            removed.append(item)
            continue
        last_dt = parse_iso(item.get("last_seen"))
        if last_dt is not None and last_dt < cutoff:
            removed.append(item)
            continue
        kept.append(item)

    # Cap total pool size by recency + salience + hits.
    salience_rank = {"high": 3, "medium": 2, "low": 1}
    kept.sort(
        key=lambda x: (
            item_sort_epoch(x.get("last_seen")),
            salience_rank.get(str(x.get("salience", "medium")), 2),
            int(x.get("hits", 1)),
        ),
        reverse=True,
    )
    if len(kept) > max_items:
        removed.extend(kept[max_items:])
        kept = kept[:max_items]
    return kept, removed


def upsert_short_term_card(root: Path, space: str, markdown_body: str, *, dry_run: bool) -> dict[str, Any]:
    existing_text, existing_rev, existing_meta = read_full_memory_doc(root, space, SHORT_TERM_FILENAME)
    payload: dict[str, Any] = {
        "slug": SHORT_TERM_SLUG,
        "title": f"短时记忆缓冲池（{space}）",
        "summary": "最近 7 天跨会话滚动短时记忆缓冲（自动维护、启动直注）。",
        "aliases": ["short-term", "working-memory", "短时记忆池"],
        "tags": ["short-term", "hippocampus", "auto"],
        "content": markdown_body,
    }
    if existing_rev and (existing_meta is not None or existing_text):
        payload["expectedRevision"] = existing_rev
    if dry_run:
        return {"dryRun": True, "space": space, "hadExisting": bool(existing_rev), "chars": len(markdown_body)}
    return run_memory_cli(root, ["topic-upsert", "--space", space, "--input=-"], input_obj=payload)


def load_state(state_dir: Path) -> dict[str, Any]:
    state = read_json(
        state_dir / "state.json",
        {
            "version": 1,
            "agy_watermarks": {},
            "replayed_sessions": {"shared": {}, "private": {}},
            "last_encode_at": None,
            "last_replay_at": {},
        },
    )
    state.setdefault("agy_watermarks", {})
    state.setdefault("replayed_sessions", {"shared": {}, "private": {}})
    for sp in SPACES:
        state["replayed_sessions"].setdefault(sp, {})
    state.setdefault("last_replay_at", {})
    return state


def load_pool(state_dir: Path, space: str) -> list[dict[str, Any]]:
    data = read_json(state_dir / f"pool_{space}.json", {"items": []})
    return list(data.get("items", []))


def save_pool(state_dir: Path, space: str, items: list[dict[str, Any]]) -> None:
    write_json_atomic(
        state_dir / f"pool_{space}.json",
        {"space": space, "updated_at": utc_now().isoformat(timespec="seconds"), "items": items},
    )


def build_encode_prompt(
    space: str,
    existing_items: list[dict[str, Any]],
    conv_title: str,
    conv_id: str,
    turns: list[dict[str, Any]],
    *,
    tz: dt.tzinfo | None = None,
) -> str:
    display_tz = tz if tz is not None else resolve_timezone(DEFAULT_TIMEZONE)
    existing_lines = (
        "\n".join(
            f"- id={it['id']} | last_seen={format_item_timestamp(it.get('last_seen'), display_tz, include_year=True)} | "
            f"hits={it.get('hits', 1)} | tag={it['tag']} | {it['text']}"
            for it in existing_items
        )
        or "（空）"
    )
    dialogue = "\n".join(f"[{t['role']}] {t['text']}" for t in turns)
    return f"""你是工作区短时记忆海马体编码器（space={space}）。
请从下方新增对话片段中，提取**未来几天跨会话再聊起时会派上用场的鲜活短时记忆**。

严格规则：
1. 只提取真实发生的新近况、新想法、临时计划、刚解决的小问题、有趣的新梗/菜谱/发现或项目最新进展。
2. 严禁提取：纯表情包斗图寒暄、一次性查完即弃的机械命令、密码/令牌等敏感凭证、以及用户明确表示“不要记录”的内容。
3. 优先**复用并更新已有条目**：如果新片段和下方现有池子里某条属于同一主题，用 `op: "touch"` 并填入对应的 `id`，给出精炼合并后的最新 `text`（不超过 90 字），绝不重复新建。
4. 真正的新话题才用 `op: "add"`（每次最多新增 3 条；每条 `text` 15–90 字，直接自然陈述，不写免责套话，不写“用户表示/根据对话”等机械套语）。
5. 如果这段增量没有值得进入短时池的新信息，直接返回 `"actions": []`。

当前短时池现有条目：
{existing_lines}

待编码对话增量（title={conv_title}, id={conv_id[:8]}）：
{dialogue}
"""


def ensure_non_root_owner_match(root: Path) -> None:
    """Prevent accidental `docker exec` (as root) from creating root-owned state or SQLite WAL files."""
    if os.geteuid() != 0:
        return
    probe = root / ".memory-db" if (root / ".memory-db").exists() else root
    st = probe.stat()
    if st.st_uid != 0:
        raise SystemExit(
            f"error: refusing to run as root against uid={st.st_uid} memory root ({root}); "
            "use `docker exec -u bun ...` (or matching non-root user) to avoid root-owned files."
        )


def cmd_encode(args: argparse.Namespace) -> int:
    root = args.root.expanduser().resolve()
    ensure_non_root_owner_match(root)
    cfg, _ = load_config(root, args.config)
    model = str(resolve_option(args.model, cfg, "encode_model"))
    tz_name = str(resolve_option(args.timezone, cfg, "timezone"))
    display_tz = resolve_timezone(tz_name)
    shared_workspaces = list(resolve_option(args.shared_workspace, cfg, "shared_workspaces"))
    idle_minutes = int(resolve_option(args.idle_minutes, cfg, "idle_minutes"))
    lookback_hours = int(resolve_option(args.lookback_hours, cfg, "encode_lookback_hours"))
    max_conversations = int(resolve_option(args.max_conversations, cfg, "max_conversations"))
    max_days = int(resolve_option(args.max_days, cfg, "max_days"))
    max_items = int(resolve_option(args.max_items, cfg, "max_items"))
    timeout = int(resolve_option(args.timeout, cfg, "encode_timeout"))

    agy_dir = args.agy_dir.expanduser().resolve()
    state_dir = ensure_private_dir(args.state_dir.expanduser().resolve())
    summary_db = agy_dir / "conversation_summaries.db"
    if not summary_db.is_file():
        raise SystemExit(f"error: agy summary database not found: {summary_db}")

    selected_spaces = SPACES if args.space == "both" else (args.space,)
    now = utc_now()
    lookback_cutoff = now - dt.timedelta(hours=lookback_hours)
    idle_cutoff = now - dt.timedelta(minutes=idle_minutes)

    lock_path = state_dir / ".hippocampus.lock"
    with lock_path.open("w") as lock_fh:
        os.chmod(lock_path, 0o600)
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("hippocampus task already running; exiting.", file=sys.stderr)
            return 0

        state = load_state(state_dir)
        watermarks: dict[str, int] = state["agy_watermarks"]

        conn = sqlite3.connect(str(summary_db), timeout=15.0)
        try:
            conn.execute("PRAGMA query_only = ON")
            rows = conn.execute(
                """
                SELECT conversation_id, title, workspace_uris, agent_name,
                       last_modified_time, step_count
                FROM conversation_summaries
                WHERE non_top_level = 0
                ORDER BY last_modified_time DESC
                LIMIT 80
                """
            ).fetchall()
        finally:
            conn.close()

        candidates: list[tuple[str, str, str, int, list[dict[str, Any]], dt.datetime]] = []
        for conv_id, title, workspace_uris, agent_name, last_mod_raw, _step_count in rows:
            if (agent_name or "").lower() == "temp":
                continue
            target_space = route_workspace_to_space(workspace_uris or "", shared_workspaces)
            if target_space not in selected_spaces:
                continue
            last_mod = parse_iso(last_mod_raw)
            if last_mod is None or last_mod < lookback_cutoff:
                continue
            if not args.force_active and last_mod > idle_cutoff:
                continue
            after_step = int(watermarks.get(conv_id, -1))
            turns, max_step, do_not_record = read_transcript_delta(agy_dir, conv_id, after_step)
            user_turns = [t for t in turns if t["role"] == "user"]
            if not user_turns:
                if max_step > after_step and not args.dry_run:
                    watermarks[conv_id] = max_step
                continue
            if do_not_record:
                print(f"[skip] {conv_id[:8]} ({title}): do-not-record marker detected")
                if not args.dry_run:
                    watermarks[conv_id] = max_step
                continue
            candidates.append((target_space, conv_id, title or conv_id[:8], max_step, turns, last_mod))

        if max_conversations > 0:
            candidates = candidates[:max_conversations]

        if not candidates:
            print(f"[{local_now(display_tz).strftime('%Y-%m-%d %H:%M:%S')}] encode: no idle conversation deltas to process.")
            if not args.dry_run:
                state["last_encode_at"] = now.isoformat(timespec="seconds")
                write_json_atomic(state_dir / "state.json", state)
            return 0

        pools: dict[str, list[dict[str, Any]]] = {sp: load_pool(state_dir, sp) for sp in selected_spaces}
        dirty_spaces: set[str] = set()

        for target_space, conv_id, title, max_step, turns, last_mod in candidates:
            existing = pools[target_space]
            prompt = build_encode_prompt(target_space, existing, title, conv_id, turns, tz=display_tz)
            first_event_dt, last_event_dt = resolve_event_timestamps(turns, last_mod or now)
            first_event_iso = first_event_dt.isoformat(timespec="seconds")
            last_event_iso = last_event_dt.isoformat(timespec="seconds")
            print(
                f"[encode] space={target_space} conv={conv_id[:8]} ({title}) "
                f"turns={len(turns)} event={format_item_timestamp(last_event_iso, display_tz, include_year=True)} model={model}"
            )
            result, _ = call_agy_json(
                prompt,
                model=model,
                schema=ENCODE_SCHEMA,
                timeout_seconds=timeout,
            )
            actions = result.get("actions", [])
            print(f"  -> {len(actions)} action(s): {json.dumps(actions, ensure_ascii=False)}")

            by_id = {str(it["id"]): it for it in existing}
            event_day = item_local_date(last_event_iso, display_tz)
            for act in actions[:5]:
                op = act.get("op")
                tag = str(act.get("tag", "note")).strip()[:24] or "note"
                text = " ".join(str(act.get("text", "")).split())[:160]
                salience = act.get("salience", "medium")
                if not text:
                    continue
                if op == "touch" and act.get("id") in by_id:
                    target = by_id[str(act["id"])]
                    prev_day = item_local_date(target.get("last_seen"), display_tz)
                    prev_dt = parse_iso(target.get("last_seen"))
                    target["tag"] = tag
                    target["text"] = text
                    target["salience"] = salience
                    if prev_dt is None or last_event_dt >= prev_dt:
                        target["last_seen"] = last_event_iso
                    target["hits"] = int(target.get("hits", 1)) + (1 if prev_day != event_day else 0)
                    dirty_spaces.add(target_space)
                else:
                    new_id = f"st-{last_event_dt.astimezone(display_tz).strftime('%m%d')}-{os.urandom(3).hex()}"
                    item = {
                        "id": new_id,
                        "tag": tag,
                        "text": text,
                        "salience": salience,
                        "hits": 1,
                        "first_seen": first_event_iso,
                        "last_seen": last_event_iso,
                        "source_conv": conv_id[:8],
                    }
                    existing.append(item)
                    by_id[new_id] = item
                    dirty_spaces.add(target_space)

            if not args.dry_run:
                watermarks[conv_id] = max_step

        for sp in selected_spaces:
            kept, removed = prune_pool_items(
                pools[sp],
                now=now,
                max_days=max_days,
                max_items=max_items,
            )
            if removed:
                dirty_spaces.add(sp)
            if sp in dirty_spaces:
                md = render_short_term_markdown(kept, space=sp, tz=display_tz)
                if args.dry_run:
                    print(f"\n[dry-run] rendered {sp}/{SHORT_TERM_FILENAME}:\n{md}")
                else:
                    save_pool(state_dir, sp, kept)
                    res = upsert_short_term_card(root, sp, md, dry_run=False)
                    print(f"[upsert] {sp}/{SHORT_TERM_FILENAME} -> rev={str(res.get('revision', ''))[:12]}")

        if not args.dry_run:
            state["last_encode_at"] = now.isoformat(timespec="seconds")
            write_json_atomic(state_dir / "state.json", state)
    return 0


def collect_recent_session_records(
    root: Path,
    space: str,
    replayed_map: dict[str, str],
    *,
    lookback_days: int,
    max_records: int = 10,
) -> list[dict[str, Any]]:
    """Collect recent un-replayed session records (including OpenCode sessions) via memory.sh."""
    index_text, _, _ = read_full_memory_doc(root, space, "INDEX.md")
    if not index_text:
        return []
    cutoff_date = (utc_now().date() - dt.timedelta(days=lookback_days)).isoformat()
    records: list[dict[str, Any]] = []
    for line in index_text.splitlines():
        m = INDEX_LINE_RE.match(line.strip())
        if not m:
            continue
        rec_date, name = m.groups()
        if rec_date < cutoff_date:
            break
        body, rev, meta = read_full_memory_doc(root, space, name)
        if not body or not rev:
            continue
        if replayed_map.get(name) == rev:
            continue
        records.append(
            {
                "name": name,
                "date": rec_date,
                "revision": rev,
                "summary": (meta or {}).get("summary", ""),
                "body": body[:6000],
            }
        )
        if len(records) >= max_records:
            break
    return records


def build_replay_prompt(
    space: str,
    memory_sections: dict[str, str],
    pool_items: list[dict[str, Any]],
    session_records: list[dict[str, Any]],
    *,
    tz: dt.tzinfo | None = None,
) -> str:
    display_tz = tz if tz is not None else resolve_timezone(DEFAULT_TIMEZONE)
    section_names = list(memory_sections.keys())
    sections_dump = "\n\n---\n\n".join(memory_sections.values())
    pool_dump = (
        "\n".join(
            f"- id={it['id']} | first={format_item_timestamp(it.get('first_seen'), display_tz, include_year=True)} | "
            f"last={format_item_timestamp(it.get('last_seen'), display_tz, include_year=True)} | "
            f"hits={it.get('hits', 1)} | salience={it.get('salience', 'medium')} | tag={it['tag']} | {it['text']}"
            for it in pool_items
        )
        or "（无短时池条目）"
    )
    rec_dump = (
        "\n\n".join(
            f"### Session Record: {r['name']} (date={r['date']})\nSummary: {r['summary']}\n{r['body']}"
            for r in session_records
        )
        or "（无新增 session 记录）"
    )
    space_guidance = (
        "这是 `private`（日常好友模式）长期记忆：维护自然、有温度、精炼合并的散文风格；"
        "严禁堆砌日期流水账或免责套话；不要破坏 `内部导航与按需提取索引`；"
        "如果改了核心背景章节且明显影响概览，请同步小幅更新 `速览摘要`；"
        "非常鲜活、值得长久回味的新梗或可爱碎片可精炼并入 `人际角色、情感审美与亲密关系` 下的 `值得收藏的趣事与可爱碎片`。"
        if space == "private"
        else "这是 `shared`（共享工作/科研模式）长期记忆：只保留真正持久的跨项目规范、工作流演变、工具约束或稳定事实；"
        "单次实验跑数明细属于 session record 或主题卡，不要把实验流水账写进 `MEMORY.md`；"
        "原地合并改写，不写免责套话。"
    )
    return f"""你是夜间睡眠记忆巩固引擎（Sleep Replay，space={space}）。
请对照下方【当前 MEMORY.md 完整内容】，审阅【短时记忆池】与【近期新增 Session Records（含 OpenCode 写入的记录）】，决定是否需要将真正持久的新进展、新偏好或新稳态事实合并进长时记忆。

核心纪律（极度重要）：
1. **宁缺毋滥**：如果没有真正持久且尚未体现在 `MEMORY.md` 里的内容，直接返回 `"memory_edits": []`！绝不为了“交差”做无意义重写。
2. **严格按现有 `## ` 二级章节定向替换**：每条 edit 的 `section` 必须**逐字精确匹配**下方允许的二级标题之一：{json.dumps(section_names, ensure_ascii=False)}。
3. **保留全部既有有效信息**：`content` 必须以原始 `## <section>` 开头，并完整保留该章节下原有全部子标题与仍然有效的既有段落，只在原位精炼合并或改写发生变化之处，**绝对不可截断、遗漏或大幅缩写原有内容**。
4. **短时池修剪（`prune_ids`）**：凡是已经完成巩固进 `MEMORY.md`、或者已经明确完结/过时不再需要常驻短时池的条目，将其 `id` 放入 `prune_ids`；仍在发酵中、未来几天还会继续聊的近况请保留（不要放进 `prune_ids`）。
5. {space_guidance}

=== 当前 MEMORY.md 各章节原文 ===
{sections_dump}

=== 当前短时记忆池 ===
{pool_dump}

=== 近期新增 Session Records ===
{rec_dump}
"""


def run_pre_replay_backup(root: Path, backup_dest: Path, space: str, *, dry_run: bool) -> None:
    backup_script = root / "backup-memory.py"
    if not backup_script.is_file():
        raise RuntimeError(f"backup-memory.py not found at {backup_script}")
    cmd = [
        sys.executable,
        str(backup_script),
        "--root",
        str(root),
        "--dest",
        str(backup_dest),
        "--space",
        space,
    ]
    if dry_run:
        cmd.append("--dry-run")
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"Pre-replay backup failed ({proc.returncode}): {proc.stderr.strip()}")
    if proc.stdout.strip():
        print(proc.stdout.strip())


def cmd_replay(args: argparse.Namespace) -> int:
    root = args.root.expanduser().resolve()
    ensure_non_root_owner_match(root)
    cfg, _ = load_config(root, args.config)
    model = str(resolve_option(args.model, cfg, "replay_model"))
    tz_name = str(resolve_option(args.timezone, cfg, "timezone"))
    display_tz = resolve_timezone(tz_name)
    lookback_days = int(resolve_option(args.lookback_days, cfg, "replay_lookback_days"))
    max_records = int(resolve_option(args.max_records, cfg, "max_records"))
    max_days = int(resolve_option(args.max_days, cfg, "max_days"))
    max_items = int(resolve_option(args.max_items, cfg, "max_items"))
    timeout = int(resolve_option(args.timeout, cfg, "replay_timeout"))

    state_dir = ensure_private_dir(args.state_dir.expanduser().resolve())
    logs_dir = ensure_private_dir(state_dir / "replay-logs")
    selected_spaces = SPACES if args.space == "both" else (args.space,)
    now = utc_now()

    lock_path = state_dir / ".hippocampus.lock"
    with lock_path.open("w") as lock_fh:
        os.chmod(lock_path, 0o600)
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("hippocampus task already running; exiting.", file=sys.stderr)
            return 0

        if args.backup_dest:
            run_pre_replay_backup(root, args.backup_dest.expanduser().resolve(), args.space, dry_run=args.dry_run)

        state = load_state(state_dir)
        failures: list[tuple[str, str]] = []

        for sp in selected_spaces:
            try:
                pool_items = load_pool(state_dir, sp)
                replayed_map: dict[str, str] = state["replayed_sessions"][sp]
                recent_records = collect_recent_session_records(
                    root,
                    sp,
                    replayed_map,
                    lookback_days=lookback_days,
                    max_records=max_records,
                )
                _, aged_out = prune_pool_items(pool_items, now=now, max_days=max_days, max_items=max_items)
                if not pool_items and not recent_records and not aged_out:
                    print(f"[replay] space={sp}: nothing new to consolidate.")
                    continue

                memory_text, memory_rev, _ = read_full_memory_doc(root, sp, "MEMORY.md")
                if not memory_text or not memory_rev:
                    print(f"[replay] space={sp}: MEMORY.md absent, skipping.")
                    continue
                memory_sections = parse_h2_sections(memory_text)
                if not memory_sections:
                    print(f"[replay] space={sp}: no level-2 sections in MEMORY.md, skipping.")
                    continue

                print(
                    f"[replay] space={sp} pool_items={len(pool_items)} "
                    f"new_sessions={len(recent_records)} model={model}"
                )
                prompt = build_replay_prompt(sp, memory_sections, pool_items, recent_records, tz=display_tz)
                result, _ = call_agy_json(
                    prompt,
                    model=model,
                    schema=REPLAY_SCHEMA,
                    timeout_seconds=timeout,
                )
                raw_edits = result.get("memory_edits", [])
                prune_ids = set(str(x) for x in result.get("prune_ids", []))
                dream_summary = str(result.get("dream_summary", "")).strip()

                valid_edits: list[dict[str, str]] = []
                diffs: list[str] = []
                for edit in raw_edits:
                    sec = str(edit.get("section", "")).strip()
                    content = str(edit.get("content", "")).strip()
                    reason = str(edit.get("reason", "")).strip()
                    if sec not in memory_sections:
                        print(f"  [warn] ignoring unknown section from model: {sec!r}", file=sys.stderr)
                        continue
                    if not content.startswith(f"## {sec}"):
                        print(f"  [warn] ignoring edit whose content does not start with '## {sec}'", file=sys.stderr)
                        continue
                    old_text = memory_sections[sec]
                    if old_text.strip() == content.strip():
                        continue
                    # Safety guard against accidental truncation (>35% shrinkage of a large section).
                    if len(old_text) > 600 and len(content) < int(len(old_text) * 0.65):
                        print(
                            f"  [warn] safety guard blocked drastic shrinkage on section {sec!r} "
                            f"({len(old_text)} -> {len(content)} chars)",
                            file=sys.stderr,
                        )
                        continue
                    valid_edits.append({"section": sec, "content": content})
                    diff_lines = difflib.unified_diff(
                        old_text.splitlines(),
                        content.splitlines(),
                        fromfile=f"{sp}/MEMORY.md::{sec} (before)",
                        tofile=f"{sp}/MEMORY.md::{sec} (after)",
                        lineterm="",
                    )
                    diffs.append(f"### Section: {sec}\nReason: {reason}\n\n```diff\n" + "\n".join(diff_lines) + "\n```")

                print(f"  -> edits={len(valid_edits)}, prune_ids={len(prune_ids)}, summary={dream_summary}")

                if args.dry_run:
                    for d in diffs:
                        print(d)
                    continue

                if valid_edits:
                    update_res = run_memory_cli(
                        root,
                        ["update", "--space", sp, "--input=-"],
                        input_obj={"name": "MEMORY.md", "expectedRevision": memory_rev, "edits": valid_edits},
                    )
                    print(f"  [updated] {sp}/MEMORY.md -> rev={str(update_res.get('revision', ''))[:12]}")

                kept, removed = prune_pool_items(
                    pool_items,
                    now=now,
                    max_days=max_days,
                    max_items=max_items,
                    explicit_prune_ids=prune_ids,
                )
                if removed or (pool_items and not kept):
                    save_pool(state_dir, sp, kept)
                    md = render_short_term_markdown(kept, space=sp, tz=display_tz)
                    upsert_short_term_card(root, sp, md, dry_run=False)
                    print(f"  [pruned] {sp} short-term pool: {len(pool_items)} -> {len(kept)}")

                for r in recent_records:
                    replayed_map[r["name"]] = r["revision"]
                # Trim old watermark map to keep state.json compact.
                if len(replayed_map) > 300:
                    for old_key in sorted(replayed_map.keys())[:-200]:
                        del replayed_map[old_key]

                state["last_replay_at"][sp] = now.isoformat(timespec="seconds")
                write_json_atomic(state_dir / "state.json", state)

                log_now = local_now(display_tz)
                log_path = logs_dir / f"{log_now.strftime('%Y-%m-%d_%H%M%S')}_{sp}.md"
                log_body = [
                    f"# Sleep Replay Log ({sp}) — {log_now.isoformat(timespec='seconds')}",
                    "",
                    f"- Model: `{model}`",
                    f"- Input pool items: {len(pool_items)} (pruned: {len(removed)})",
                    f"- Input session records: {', '.join(r['name'] for r in recent_records) or 'none'}",
                    f"- Applied MEMORY.md section edits: {len(valid_edits)}",
                    "",
                    "## Dream Summary",
                    dream_summary or "（无摘要）",
                    "",
                    "## Diffs",
                    "\n\n".join(diffs) if diffs else "（本次无长时记忆改动）",
                    "",
                ]
                log_path.write_text("\n".join(log_body), encoding="utf-8")
                os.chmod(log_path, 0o600)
                print(f"  [log] wrote {log_path}")
            except Exception as exc:
                err_msg = f"{type(exc).__name__}: {exc}"
                failures.append((sp, err_msg))
                print(f"[replay] space={sp} FAILED: {err_msg}", file=sys.stderr)
                if not args.dry_run:
                    err_now = local_now(display_tz)
                    err_path = logs_dir / f"{err_now.strftime('%Y-%m-%d_%H%M%S')}_{sp}_ERROR.md"
                    err_body = [
                        f"# Sleep Replay ERROR ({sp}) — {err_now.isoformat(timespec='seconds')}",
                        "",
                        f"- Model: `{model}`",
                        f"- Error: `{err_msg}`",
                        "",
                    ]
                    err_path.write_text("\n".join(err_body), encoding="utf-8")
                    os.chmod(err_path, 0o600)
                    print(f"  [log] wrote {err_path}", file=sys.stderr)
    return 1 if failures else 0


def cmd_status(args: argparse.Namespace) -> int:
    root = args.root.expanduser().resolve()
    cfg, cfg_path = load_config(root, args.config)
    tz_name = str(resolve_option(args.timezone, cfg, "timezone"))
    display_tz = resolve_timezone(tz_name)
    state_dir = args.state_dir.expanduser().resolve()
    state = load_state(state_dir)
    print(f"Config file:    {cfg_path or '(built-in defaults)'}")
    print(f"Encode model:   {cfg['encode_model']}")
    print(f"Replay model:   {cfg['replay_model']}")
    print(f"Timezone:       {tz_name} ({format_tz_label(display_tz)})")
    print(f"Shared routes:  {', '.join(cfg['shared_workspaces']) or '(none)'}")
    print(f"State dir:      {state_dir}")
    print(f"Last encode:    {state.get('last_encode_at') or 'never'}")
    print(f"Tracked agy IDs:{len(state.get('agy_watermarks', {}))}")
    for sp in SPACES:
        pool = load_pool(state_dir, sp)
        print(
            f"Space [{sp:7s}]: pool={len(pool)} items | "
            f"replayed_sessions={len(state.get('replayed_sessions', {}).get(sp, {}))} | "
            f"last_replay={state.get('last_replay_at', {}).get(sp) or 'never'}"
        )
    logs_dir = state_dir / "replay-logs"
    if logs_dir.is_dir():
        recent_logs = sorted(logs_dir.glob("*.md"), reverse=True)[:5]
        if recent_logs:
            print("Recent dream logs:")
            for p in recent_logs:
                print(f"  - {p.name}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Hippocampus short-term memory encoder & nightly sleep replay for workspace-memory."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_enc = sub.add_parser("encode", help="Incrementally encode idle agy conversations into short-term buffer.")
    p_enc.add_argument("--root", type=Path, default=Path("/home/bun/workspace"))
    p_enc.add_argument("--config", type=Path, default=None, help="JSON config file (default: <root>/memory-hippocampus.json if present).")
    p_enc.add_argument("--agy-dir", type=Path, default=DEFAULT_AGY_DIR)
    p_enc.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    p_enc.add_argument("--space", choices=("shared", "private", "both"), default="both")
    p_enc.add_argument(
        "--shared-workspace",
        action="append",
        default=None,
        help="Workspace URI substring routed to shared space (repeatable; overrides config).",
    )
    p_enc.add_argument("--model", default=None)
    p_enc.add_argument("--timezone", default=None, help="Display/day-boundary timezone (IANA name or UTC+N; overrides config).")
    p_enc.add_argument("--idle-minutes", type=int, default=None)
    p_enc.add_argument("--lookback-hours", type=int, default=None)
    p_enc.add_argument("--max-conversations", type=int, default=None)
    p_enc.add_argument("--max-days", type=int, default=None)
    p_enc.add_argument("--max-items", type=int, default=None)
    p_enc.add_argument("--timeout", type=int, default=None)
    p_enc.add_argument("--force-active", action="store_true", help="Include active conversations without waiting idle-minutes.")
    p_enc.add_argument("--dry-run", action="store_true")

    p_rep = sub.add_parser("replay", help="Nightly sleep replay consolidating short-term buffer & session records into MEMORY.md.")
    p_rep.add_argument("--root", type=Path, default=Path("/home/bun/workspace"))
    p_rep.add_argument("--config", type=Path, default=None, help="JSON config file (default: <root>/memory-hippocampus.json if present).")
    p_rep.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    p_rep.add_argument("--backup-dest", type=Path, default=None, help="If set, run backup-memory.py to this directory before replay.")
    p_rep.add_argument("--space", choices=("shared", "private", "both"), default="both")
    p_rep.add_argument("--model", default=None)
    p_rep.add_argument("--timezone", default=None, help="Display/day-boundary timezone (IANA name or UTC+N; overrides config).")
    p_rep.add_argument("--lookback-days", type=int, default=None)
    p_rep.add_argument("--max-records", type=int, default=None)
    p_rep.add_argument("--max-days", type=int, default=None)
    p_rep.add_argument("--max-items", type=int, default=None)
    p_rep.add_argument("--timeout", type=int, default=None)
    p_rep.add_argument("--dry-run", action="store_true")

    p_st = sub.add_parser("status", help="Show hippocampus buffer and replay status.")
    p_st.add_argument("--root", type=Path, default=Path("/home/bun/workspace"))
    p_st.add_argument("--config", type=Path, default=None)
    p_st.add_argument("--timezone", default=None, help="Display timezone (overrides config).")
    p_st.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    return parser


def main(argv: list[str]) -> int:
    os.umask(0o077)
    args = build_parser().parse_args(argv)
    if args.command == "encode":
        return cmd_encode(args)
    if args.command == "replay":
        return cmd_replay(args)
    if args.command == "status":
        return cmd_status(args)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
