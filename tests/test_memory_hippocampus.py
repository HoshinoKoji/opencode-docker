"""Focused unit tests for memory-hippocampus.py helper logic."""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parent.parent / "memory-hippocampus.py"
SPEC = importlib.util.spec_from_file_location("memory_hippocampus", MODULE_PATH)
assert SPEC and SPEC.loader
mh = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mh)


def test_parse_h2_sections_ignores_code_fences():
    md = (
        "# Title\n\n"
        "## First Section\n"
        "line 1\n"
        "```md\n"
        "## Not A Real Heading\n"
        "```\n"
        "### Nested\n"
        "subtext\n\n"
        "## Second Section\n"
        "body 2\n"
    )
    sections = mh.parse_h2_sections(md)
    assert list(sections.keys()) == ["First Section", "Second Section"]
    assert "## Not A Real Heading" in sections["First Section"]
    assert "### Nested" in sections["First Section"]
    assert sections["Second Section"] == "## Second Section\nbody 2"


def test_route_workspace_to_space():
    assert mh.route_workspace_to_space('["file:///home/bun/workspace"]', ["combandit"]) == "private"
    assert mh.route_workspace_to_space('["file:///home/bun/combandit"]', ["combandit"]) == "shared"
    runner_uri = json.dumps([f"file://{mh.DEFAULT_RUNNER_DIR}"])
    assert mh.route_workspace_to_space(runner_uri, ["combandit"]) == "ignore"


def test_prune_and_render_short_term_pool():
    now = dt.datetime(2026, 12, 24, 12, 0, tzinfo=dt.timezone.utc)
    items = [
        {"id": "old", "tag": "stale", "text": "too old", "salience": "low", "hits": 1, "last_seen": "2026-12-10T00:00:00+00:00"},
        {"id": "pruned", "tag": "done", "text": "already consolidated", "salience": "high", "hits": 3, "last_seen": "2026-12-24T10:00:00+00:00"},
        {"id": "keep1", "tag": "math", "text": "讨论了测度与复合映射", "salience": "high", "hits": 2, "last_seen": "2026-12-24T11:00:00+00:00"},
        {"id": "keep2", "tag": "food", "text": "芥末土豆泥做法", "salience": "medium", "hits": 1, "last_seen": "2026-12-23T09:00:00+00:00"},
    ]
    kept, removed = mh.prune_pool_items(
        items, now=now, max_days=7, max_items=10, explicit_prune_ids={"pruned"}
    )
    assert [i["id"] for i in kept] == ["keep1", "keep2"]
    assert {i["id"] for i in removed} == {"old", "pruned"}

    rendered = mh.render_short_term_markdown(kept, space="private", tz=mh.resolve_timezone("Asia/Shanghai"))
    assert "UTC+8" in rendered
    assert "[12-24 19:00 ×2] **math**：讨论了测度与复合映射" in rendered
    assert "[12-23 17:00] **food**：芥末土豆泥做法" in rendered

    rendered_utc = mh.render_short_term_markdown(kept, space="private", tz=dt.timezone.utc)
    assert "[12-24 11:00 ×2] **math**：讨论了测度与复合映射" in rendered_utc
    assert "[12-23 09:00] **food**：芥末土豆泥做法" in rendered_utc


def test_timezone_resolution_midnight_rollover_and_event_timestamps():
    sh = mh.resolve_timezone("Asia/Shanghai")
    assert mh.format_tz_label(sh) == "UTC+8"
    assert mh.format_tz_label(mh.resolve_timezone("UTC+05:30")) == "UTC+5:30"
    assert mh.format_tz_label(mh.resolve_timezone("UTC")) == "UTC"

    # 2026-12-24T17:14:33Z is 2026-12-25 01:14 in Asia/Shanghai.
    ts = "2026-12-24T17:14:33+00:00"
    assert mh.format_item_timestamp(ts, sh) == "12-25 01:14"
    assert mh.item_local_date(ts, sh) == "2026-12-25"
    assert mh.item_local_date(ts, dt.timezone.utc) == "2026-12-24"

    # Extract actual event bounds from transcript turns, falling back when empty.
    fallback = dt.datetime(2026, 12, 24, 14, 0, tzinfo=dt.timezone.utc)
    turns = [
        {"role": "user", "time": "2026-12-23T06:50:00Z", "text": "hi"},
        {"role": "assistant", "time": "2026-12-23T07:06:15Z", "text": "hello"},
    ]
    first_dt, last_dt = mh.resolve_event_timestamps(turns, fallback)
    assert first_dt == dt.datetime(2026, 12, 23, 6, 50, tzinfo=dt.timezone.utc)
    assert last_dt == dt.datetime(2026, 12, 23, 7, 6, 15, tzinfo=dt.timezone.utc)

    fb_first, fb_last = mh.resolve_event_timestamps([], fallback)
    assert fb_first == fallback and fb_last == fallback

    # Sorting uses real epoch timestamps even across mixed ISO timezone offsets.
    mixed = [
        {"id": "earlier", "tag": "a", "text": "earlier", "hits": 1, "last_seen": "2026-12-24T23:00:00+08:00"},
        {"id": "later", "tag": "b", "text": "later", "hits": 1, "last_seen": "2026-12-24T16:00:00+00:00"},
    ]
    md = mh.render_short_term_markdown(mixed, space="private", tz=sh)
    assert md.index("**b**") < md.index("**a**")


def test_read_transcript_delta_extracts_turns_and_do_not_record(tmp_path: Path):
    conv_id = "conv-test"
    log_dir = tmp_path / "brain" / conv_id / ".system_generated" / "logs"
    log_dir.mkdir(parents=True)
    events = [
        {"step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-12-24T01:00:00Z", "content": "<USER_REQUEST>\n旧消息\n</USER_REQUEST>"},
        {"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "created_at": "2026-12-24T01:00:05Z", "content": "旧回复"},
        {"step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT", "created_at": "2026-12-24T02:00:00Z", "content": "<USER_REQUEST>\n这个不要记录哦\n</USER_REQUEST>"},
        {"step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "created_at": "2026-12-24T02:00:05Z", "content": "好的不记录\n```py\nprint(1)\n```"},
    ]
    (log_dir / "transcript.jsonl").write_text(
        "\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n",
        encoding="utf-8",
    )
    turns, max_step, dnr = mh.read_transcript_delta(tmp_path, conv_id, after_step=1)
    assert max_step == 3
    assert dnr is True
    assert len(turns) == 2
    assert turns[0]["text"] == "这个不要记录哦"
    assert "[代码块省略]" in turns[1]["text"]


def test_load_config_precedence_and_validation(tmp_path: Path):
    # Without config file, returns built-in defaults.
    cfg_default, path_default = mh.load_config(tmp_path)
    assert path_default is None
    assert cfg_default["encode_model"] == mh.DEFAULT_ENCODE_MODEL
    assert cfg_default["replay_model"] == mh.DEFAULT_REPLAY_MODEL

    # Default <root>/memory-hippocampus.json overrides defaults.
    repo_cfg = tmp_path / "memory-hippocampus.json"
    repo_cfg.write_text(
        json.dumps({"encode_model": "gemini-4-hydrogen-low", "replay_model": "gemini-helium-high", "max_days": 10}),
        encoding="utf-8",
    )
    cfg_loaded, path_loaded = mh.load_config(tmp_path)
    assert path_loaded == repo_cfg.resolve()
    assert cfg_loaded["encode_model"] == "gemini-4-hydrogen-low"
    assert cfg_loaded["replay_model"] == "gemini-helium-high"
    assert cfg_loaded["max_days"] == 10
    assert mh.resolve_option("gemini-4-neon-xhigh", cfg_loaded, "replay_model") == "gemini-4-neon-xhigh"
    assert mh.resolve_option(None, cfg_loaded, "replay_model") == "gemini-helium-high"

    # Unknown keys fail fast.
    bad_cfg = tmp_path / "bad.json"
    bad_cfg.write_text(json.dumps({"bogus_key": 1}), encoding="utf-8")
    try:
        mh.load_config(tmp_path, bad_cfg)
    except SystemExit as exc:
        assert "unknown config key" in str(exc)
    else:
        raise AssertionError("expected SystemExit on unknown config key")


def test_upsert_short_term_card_create_and_replace(tmp_path: Path):
    # Wire a thin memory.sh wrapper in tmp_path pointing at the real workspace CLI.
    cli_js = Path(__file__).resolve().parent.parent / "config/chat/memory-plugin/cli.js"
    mem_sh = tmp_path / "memory.sh"
    mem_sh.write_text(f'#!/bin/sh\nset -eu\nexec bun "{cli_js}" "$@"\n', encoding="utf-8")
    mem_sh.chmod(0o755)

    # First call: card does not exist yet (memory.sh read returns empty placeholder with empty-string sha256).
    first = mh.upsert_short_term_card(tmp_path, "private", "# Short-Term\n- item 1\n", dry_run=False)
    assert first.get("revision")

    # Second call: card exists and must supply expectedRevision cleanly.
    second = mh.upsert_short_term_card(tmp_path, "private", "# Short-Term\n- item 1\n- item 2\n", dry_run=False)
    assert second.get("revision") and second["revision"] != first["revision"]

    body, rev, meta = mh.read_full_memory_doc(tmp_path, "private", mh.SHORT_TERM_FILENAME)
    assert rev == second["revision"]
    assert meta is not None and meta.get("type") == "topic"
    assert "item 2" in (body or "")


def test_parse_agy_stream_output_and_stdin_transport(monkeypatch):
    ndjson = "\n".join(
        [
            json.dumps({"event": "init", "conversation_id": "conv-123", "init": {"model": "m"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 1}}),
            json.dumps(
                {
                    "event": "result",
                    "result": {
                        "conversation_id": "conv-123",
                        "status": "SUCCESS",
                        "response": "extra prose\n{\"actions\": []}\n",
                        "structured_output": {"actions": [], "note": "ok"},
                    },
                }
            ),
        ]
    )
    res, cid = mh.parse_agy_stream_output(ndjson)
    assert cid == "conv-123"
    assert res is not None and res["structured_output"] == {"actions": [], "note": "ok"}

    calls: list[tuple[list[str], str | None]] = []

    class DummyProc:
        def __init__(self, returncode: int, stdout: str, stderr: str = ""):
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd, **kwargs):
        calls.append((cmd, kwargs.get("input")))
        if cmd[:3] == ["agy", "conversations", "clean"]:
            return DummyProc(0, "")
        return DummyProc(0, ndjson)

    monkeypatch.setattr(mh.subprocess, "run", fake_run)
    huge_prompt = "x" * 200_000
    payload, returned_cid = mh.call_agy_json(
        huge_prompt,
        model="gemini-4-neon-high",
        schema=mh.REPLAY_SCHEMA,
        timeout_seconds=60,
    )
    assert payload == {"actions": [], "note": "ok"}
    assert returned_cid == "conv-123"
    assert len(calls) == 2
    main_cmd, stdin_data = calls[0]
    # Prompt must travel via stream-json stdin, never in argv.
    assert huge_prompt not in main_cmd
    assert "--input-format" in main_cmd and "stream-json" in main_cmd
    assert stdin_data is not None
    decoded = json.loads(stdin_data)
    assert decoded == {"event": "user", "message": {"role": "user", "content": huge_prompt}}
    assert calls[1][0] == ["agy", "conversations", "clean", "--yes", "conv-123"]


def test_replay_isolates_space_failures(tmp_path: Path, monkeypatch):
    state_dir = tmp_path / "state"
    (state_dir / "replay-logs").mkdir(parents=True)
    mh.save_pool(
        state_dir,
        "shared",
        [{"id": "s1", "tag": "t", "text": "shared item", "salience": "low", "hits": 1, "last_seen": "2026-12-24T10:00:00+00:00"}],
    )
    mh.save_pool(
        state_dir,
        "private",
        [{"id": "p1", "tag": "t", "text": "private item", "salience": "low", "hits": 1, "last_seen": "2026-12-24T10:00:00+00:00"}],
    )

    monkeypatch.setattr(mh, "ensure_non_root_owner_match", lambda root: None)
    monkeypatch.setattr(mh, "collect_recent_session_records", lambda *a, **kw: [])
    monkeypatch.setattr(
        mh,
        "read_full_memory_doc",
        lambda root, sp, name: ("# Mem\n\n## Sec\nbody\n", "rev-1", {"type": "long_term"}),
    )

    seen_spaces: list[str] = []

    def fake_call_agy(prompt, **kwargs):
        if "space=shared" in prompt:
            seen_spaces.append("shared")
            raise RuntimeError("boom shared")
        seen_spaces.append("private")
        return {"memory_edits": [], "prune_ids": [], "dream_summary": "private ok"}, "cid-p"

    monkeypatch.setattr(mh, "call_agy_json", fake_call_agy)
    rc = mh.main(
        [
            "replay",
            "--root",
            str(tmp_path),
            "--state-dir",
            str(state_dir),
            "--space",
            "both",
        ]
    )
    assert rc == 1
    assert seen_spaces == ["shared", "private"]
    logs = sorted(p.name for p in (state_dir / "replay-logs").glob("*.md"))
    assert any(name.endswith("_shared_ERROR.md") for name in logs)
    assert any(name.endswith("_private.md") for name in logs)



