"""Focused checks for installation, config mirroring, and launching; no daemon needed."""

import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[1]
ENTRYPOINT = ROOT / "docker" / "entrypoint.sh"


def run_entrypoint(home, source, *command, auth_source=None, profile_source=None):
    env = os.environ.copy()
    for key in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "CARGO_HOME"):
        env.pop(key, None)
    env.update(
        HOME=str(home),
        OPENCODE_HOME=str(home),
        OPENCODE_CONFIG_INPUT=str(source),
        OPENCODE_AUTH_INPUT=str(auth_source or home.parent / "no-auth"),
        OPENCODE_UID=str(os.getuid()),
        OPENCODE_GID=str(os.getgid()),
    )
    env.pop("OPENCODE_CONFIG", None)
    env.pop("OPENCODE_PROFILE_INPUT", None)
    if profile_source:
        env["OPENCODE_PROFILE_INPUT"] = str(profile_source)
    return subprocess.run(
        ["sh", str(ENTRYPOINT), *command],
        env=env,
        cwd=home.parent,
        text=True,
        capture_output=True,
        check=True,
    )


def test_config_updates_and_deletions_keep_instance_dependencies(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "opencode.jsonc").write_text('{"model":"provider/first"}')
    (source / "agents").mkdir()
    (source / "agents" / "old.md").write_text("old agent")
    (source / "package.json").write_text('{"dependencies":{"plugin-lib":"1.0.0"}}')
    (source / "package.json").chmod(0o444)
    (source / "agents").chmod(0o555)
    (source / "node_modules").mkdir()
    (source / "node_modules" / "host-only").write_text("do not copy")

    home = tmp_path / "instance"
    run_entrypoint(home, source, "sh", "-c", "printf '%s-%s' \"$1\" \"$2\"", "sh", "alpha beta", "gamma")
    mirror = home / ".config" / "opencode"
    assert (mirror / "opencode.jsonc").read_text() == (source / "opencode.jsonc").read_text()
    assert json.loads((mirror / "package.json").read_text())["dependencies"] == {"plugin-lib": "1.0.0"}
    assert not (mirror / "node_modules").exists()
    (mirror / "package.json").write_text('{"dependencies":{"plugin-lib":"1.0.0","generated":"1"}}')

    (mirror / "node_modules").mkdir()
    (mirror / "node_modules" / "instance-only").write_text("keep")
    (mirror / "bun.lock").write_text("generated lock")
    (source / "agents").chmod(0o755)
    (source / "agents" / "old.md").unlink()
    (source / "opencode.jsonc").write_text('{"model":"provider/second"}')
    result = run_entrypoint(home, source, "sh", "-c", "printf '%s-%s' \"$1\" \"$2\"", "sh", "alpha beta", "gamma")

    assert result.stdout == "alpha beta-gamma"
    assert result.stderr == ""
    assert not (mirror / "agents" / "old.md").exists()
    assert json.loads((mirror / "opencode.jsonc").read_text())["model"] == "provider/second"
    assert (mirror / "node_modules" / "instance-only").read_text() == "keep"
    assert (mirror / "bun.lock").read_text() == "generated lock"
    assert not (source / "node_modules" / "instance-only").exists()


def test_credentials_are_seeded_once_and_refreshes_survive_restart(tmp_path):
    source = tmp_path / "config"
    source.mkdir()
    (source / "opencode.jsonc").write_text("{}")
    auth = tmp_path / "auth-source"
    auth.mkdir()
    (auth / "auth.json").write_text('{"token":"seed"}')
    home = tmp_path / "instance"

    run_entrypoint(home, source, "true", auth_source=auth)
    credentials = home / ".local" / "share" / "opencode" / "auth.json"
    assert credentials.read_text() == '{"token":"seed"}'
    assert credentials.stat().st_mode & 0o777 == 0o600
    credentials.write_text('{"token":"refreshed"}')
    run_entrypoint(home, source, "true", auth_source=auth)

    assert credentials.read_text() == '{"token":"refreshed"}'
    assert (auth / "auth.json").read_text() == '{"token":"seed"}'


def test_chat_profile_keeps_the_shared_global_preferences(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    (source / "opencode.jsonc").write_text('{"model":"provider/shared"}')
    home = tmp_path / "instance"
    result = run_entrypoint(
        home, source, "sh", "-c", 'printf "%s" "$OPENCODE_CONFIG"',
        profile_source=ROOT / "config/chat",
    )
    mirror = home / ".config/opencode"
    assert json.loads((mirror / "opencode.jsonc").read_text())["model"] == "provider/shared"
    assert result.stdout == str(mirror / ".runtime-profile/opencode.jsonc")
    assert (mirror / "agents/serious.md").is_file()
    assert (mirror / ".runtime-profile/memory-plugin/index.js").is_file()
    assert (mirror / ".runtime-profile/memory-plugin/store.js").is_file()
    assert not (mirror / ".runtime-profile/memory-mcp").exists()

    run_entrypoint(home, source, "true")
    assert not (mirror / "agents/serious.md").exists()
    assert not (mirror / ".runtime-profile").exists()


@pytest.fixture
def launcher_workspace(tmp_path):
    workspace = tmp_path / "workspace with spaces"
    workspace.mkdir()
    shutil.copy(ROOT / "start.sh", workspace / "start.sh")
    shutil.copy(ROOT / "versions.env", workspace / "versions.env")
    for name in ("compose.yaml", "compose.build.yaml", "compose.override.yaml"):
        (workspace / name).write_text("services: {}\n")

    tools = tmp_path / "bin"
    tools.mkdir()
    args_log = tmp_path / "docker-args"
    versions_log = tmp_path / "versions"
    bake_log = tmp_path / "bake-definition"
    temporary = tmp_path / "temporary"
    temporary.mkdir()
    docker = tools / "docker"
    docker.write_text(
        '#!/bin/sh\n'
        'set -eu\n'
        'printf "%s\\000" "$@" >> "$ARGS_LOG"\n'
        'printf "\\000" >> "$ARGS_LOG"\n'
        'printf "%s\\n" "$BUN_VERSION" "${OPENCODE_VERSION-$OPENCODE_DEFAULT_VERSION}" "$OPENCODE_DEFAULT_CONFIG_SOURCE" > "$VERSIONS_LOG"\n'
        'for key in BUN_VERSION UV_VERSION OPENCODE_VERSION OPENCODE_PORT OPENCODE_AGY_WEB_PORT OPENCODE_AGY_WEB OPENCODE_AGY_BRIDGE OPENCODE_AGY_BRIDGE_PORT OPENCODE_AGY_BRIDGE_HOST OPENCODE_AGY_BRIDGE_TOKEN OPENCODE_AGY_BRIDGE_SCRIPT OPENCODE_BIND_ADDRESS OPENCODE_IMAGE OPENCODE_CONFIG_SOURCE OPENCODE_SKILLS_SOURCE OPENCODE_AGY_SKILLS_SOURCE OPENCODE_AGY_WEB_SOURCE OPENCODE_SERVER_USERNAME OPENCODE_SERVER_PASSWORD OPENCODE_HTTP_PROXY OPENCODE_HTTPS_PROXY HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do\n'
        '  printf "%s=" "$key"\n'
        '  printenv "$key" || printf "<unset>\\n"\n'
        'done > "$VERSIONS_LOG.env"\n'
        'if [ "$1" = compose ]; then\n'
        '  for argument in "$@"; do\n'
        '    if [ "$argument" = --print ]; then\n'
        '      if [ "$FAILURE" = print ]; then exit 7; fi\n'
        '      printf "%s\\n" \'{"target":{"opencode":{"context":"resolved-context"}}}\'\n'
        '    fi\n'
        '  done\n'
        'elif [ "$1" = buildx ]; then\n'
        '  cp "$4" "$BAKE_LOG"\n'
        '  if [ "$FAILURE" = bake ]; then exit 8; fi\n'
        'fi\n'
    )
    docker.chmod(0o755)
    env = os.environ.copy()
    env.update(
        PATH=f"{tools}:{env['PATH']}",
        ARGS_LOG=str(args_log),
        VERSIONS_LOG=str(versions_log),
        BAKE_LOG=str(bake_log),
        TMPDIR=str(temporary),
        FAILURE="",
        BUN_VERSION="9.8.7",
        HOME=str(tmp_path / "home"),
    )
    env.pop("OPENCODE_CONFIG_SOURCE", None)
    env.pop("OPENCODE_VERSION", None)
    env.pop("OPENCODE_IMAGE", None)
    return workspace, env, args_log, versions_log, bake_log, temporary


def launcher_calls(args_log):
    return [
        entry.decode().split("\0")
        for entry in args_log.read_bytes().rstrip(b"\0").split(b"\0\0")
    ]


@pytest.mark.parametrize("build", [False, True])
@pytest.mark.parametrize("opencode_override", [None, "2.0.0"])
@pytest.mark.parametrize("with_override", [False, True])
def test_launcher_ignores_host_env_and_applies_cli_flags_and_versions(
    launcher_workspace, tmp_path, build, opencode_override, with_override,
):
    workspace, env, args_log, versions_log, bake_log, temporary = launcher_workspace
    if not with_override:
        (workspace / "compose.override.yaml").unlink()
    # Poison host env vars; start.sh must ignore all of them and rely on CLI flags + versions.env.
    env.update(
        BUN_VERSION="9.8.7",
        UV_VERSION="9.9.9",
        OPENCODE_VERSION="9.9.9",
        OPENCODE_PORT="19999",
        OPENCODE_IMAGE="poison:env",
        HTTP_PROXY="http://poison:1111",
        http_proxy="http://poison:1111",
    )
    command = ["sh", str(workspace / "start.sh"), "--bun-version", "1.9.9"]
    if opencode_override:
        command += ["--opencode-version", opencode_override]
    if build:
        command.append("--build")
    subprocess.run(command, cwd=tmp_path, env=env, check=True)

    calls = launcher_calls(args_log)
    prefix = ["compose", "--project-directory", str(workspace)]
    if build:
        prefix += [
            "-f", str(workspace / "compose.yaml"),
            "-f", str(workspace / "compose.build.yaml"),
        ]
        if with_override:
            prefix += ["-f", str(workspace / "compose.override.yaml")]
        assert len(calls) == 3
        assert calls[0] == prefix + ["build", "--print", "opencode"]
        assert calls[1][:3] == ["buildx", "bake", "--file"]
        assert calls[1][4:] == [
            "--allow=network.host", f"--allow=fs.read={workspace}", "--load", "opencode",
        ]
        assert json.loads(bake_log.read_text()) == {
            "target": {"opencode": {"context": "resolved-context"}},
        }
        assert not Path(calls[1][3]).exists()
        assert calls[2] == prefix + ["up", "-d", "--no-build", "--pull", "never"]
    else:
        assert calls == [prefix + ["up", "-d", "--pull", "always"]]
        assert not bake_log.exists()
    assert not list(temporary.iterdir())
    default_opencode = subprocess.check_output(
        ["sh", "-c", '. "$1"; printf "%s" "$OPENCODE_VERSION"', "versions", str(ROOT / "versions.env")],
        text=True,
    )
    assert versions_log.read_text().splitlines() == [
        "1.9.9", opencode_override or default_opencode, str(workspace / "config" / "opencode")
    ]
    settings = dict(line.split("=", 1) for line in Path(f"{versions_log}.env").read_text().splitlines())
    assert settings["OPENCODE_PORT"] == "<unset>"
    assert settings["OPENCODE_IMAGE"] == "<unset>"
    assert settings["HTTP_PROXY"] == "<unset>"
    assert settings["http_proxy"] == "<unset>"


@pytest.mark.parametrize("failure,expected_count", [("print", 1), ("bake", 2)])
def test_launcher_does_not_start_after_a_failed_build(launcher_workspace, tmp_path, failure, expected_count):
    workspace, env, args_log, _, _, temporary = launcher_workspace
    env["FAILURE"] = failure
    result = subprocess.run(
        ["sh", str(workspace / "start.sh"), "--build"],
        cwd=tmp_path, env=env, text=True, capture_output=True,
    )
    assert result.returncode != 0
    calls = launcher_calls(args_log)
    assert len(calls) == expected_count
    assert not any("up" in call for call in calls)
    assert not list(temporary.iterdir())


def test_launcher_build_consumes_switch_and_keeps_up_arguments(launcher_workspace, tmp_path):
    workspace, env, args_log, _, _, _ = launcher_workspace
    subprocess.run(
        ["sh", str(workspace / "start.sh"), "--build=true", "--", "--wait", "--timeout", "60", "opencode"],
        cwd=tmp_path, env=env, check=True,
    )
    calls = launcher_calls(args_log)
    assert calls[-1][-9:] == ["up", "-d", "--no-build", "--pull", "never", "--wait", "--timeout", "60", "opencode"]
    assert "--build=true" not in calls[-1]


@pytest.mark.parametrize("arguments", [
    ["--port"], ["--port="], ["--port", "--build"], ["--port", "0"],
    ["--port", "65536"], ["--port", "abc"], ["--port", "999999999999999999999"],
    ["--image="], ["--config-source="], ["--prot", "8090"], ["--wait"],
])
def test_launcher_rejects_invalid_flags_before_side_effects(launcher_workspace, arguments):
    workspace, env, args_log, _, _, _ = launcher_workspace
    result = subprocess.run(
        ["sh", str(workspace / "start.sh"), *arguments],
        env=env, text=True, capture_output=True,
    )
    assert result.returncode == 2
    assert "--help" in result.stderr
    assert not args_log.exists()
    assert not (workspace / "projects").exists()


def test_launcher_help_needs_no_tools_or_versions(launcher_workspace):
    workspace, env, args_log, _, _, _ = launcher_workspace
    (workspace / "versions.env").write_text("exit 99\n")
    result = subprocess.run(
        ["sh", str(workspace / "start.sh"), "--help"],
        env=env, text=True, capture_output=True,
    )
    assert result.returncode == 0
    assert "--disable-proxy" in result.stdout
    assert "COMPOSE_UP_ARGUMENTS" in result.stdout
    assert not args_log.exists()
    assert not (workspace / "projects").exists()


@pytest.mark.parametrize("build", [False, True])
def test_launcher_flags_override_environment_and_keep_quoted_values(launcher_workspace, build):
    workspace, env, args_log, versions_log, _, _ = launcher_workspace
    env.update(OPENCODE_PORT="1000", OPENCODE_IMAGE="old:image", OPENCODE_HTTP_PROXY="old")
    flags = [
        "--port=8090", "--port", "8091", "--agy-web-port=8092", "--no-agy-web",
        "--agy-bridge", "--agy-bridge-port=14199", "--agy-bridge-host=127.0.0.1",
        "--agy-bridge-token=bridge-secret", "--agy-bridge-script=/tmp/bridge.ts",
        "--bind", "127.0.0.1", "--image=new:image",
        "--config-source", "config with spaces",
        "--skills-source=skills with spaces",
        "--agy-skills-source=agy skills dir",
        "--agy-web-source=agy web dir",
        "--username=alice", "--password=secret",
        "--proxy", "http://proxy:7890",
        "--https-proxy=https://secure:7891",
        "--all-proxy=socks5://proxy:7892",
        "--no-proxy=localhost,127.0.0.1",
    ]
    if build:
        flags.append("--build")
    subprocess.run(
        ["sh", str(workspace / "start.sh"), *flags, "--", "--timeout", "60", "service name"],
        env=env, check=True,
    )
    settings = dict(line.split("=", 1) for line in Path(f"{versions_log}.env").read_text().splitlines())
    assert settings["OPENCODE_PORT"] == "8091"
    assert settings["OPENCODE_AGY_WEB_PORT"] == "8092"
    assert settings["OPENCODE_AGY_WEB"] == "0"
    assert settings["OPENCODE_AGY_BRIDGE"] == "1"
    assert settings["OPENCODE_AGY_BRIDGE_PORT"] == "14199"
    assert settings["OPENCODE_AGY_BRIDGE_HOST"] == "127.0.0.1"
    assert settings["OPENCODE_AGY_BRIDGE_TOKEN"] == "bridge-secret"
    assert settings["OPENCODE_AGY_BRIDGE_SCRIPT"] == "/tmp/bridge.ts"
    assert settings["OPENCODE_BIND_ADDRESS"] == "127.0.0.1"
    assert settings["OPENCODE_IMAGE"] == "new:image"
    assert settings["OPENCODE_CONFIG_SOURCE"] == "config with spaces"
    assert settings["OPENCODE_SKILLS_SOURCE"] == "skills with spaces"
    assert settings["OPENCODE_AGY_SKILLS_SOURCE"] == "agy skills dir"
    assert settings["OPENCODE_AGY_WEB_SOURCE"] == "agy web dir"
    assert settings["OPENCODE_SERVER_USERNAME"] == "alice"
    assert settings["OPENCODE_SERVER_PASSWORD"] == "secret"
    assert settings["OPENCODE_HTTP_PROXY"] == "http://proxy:7890"
    assert settings["OPENCODE_HTTPS_PROXY"] == "https://secure:7891"
    assert settings["ALL_PROXY"] == "socks5://proxy:7892"
    assert settings["NO_PROXY"] == "localhost,127.0.0.1"
    assert launcher_calls(args_log)[-1][-3:] == ["--timeout", "60", "service name"]


@pytest.mark.parametrize("enable_again", [False, True])
def test_launcher_disable_proxy_clears_every_fallback(launcher_workspace, enable_again):
    workspace, env, _, versions_log, _, _ = launcher_workspace
    keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
            "http_proxy", "https_proxy", "all_proxy", "no_proxy",
            "OPENCODE_HTTP_PROXY", "OPENCODE_HTTPS_PROXY"]
    env.update({key: "inherited-proxy" for key in keys})
    flags = ["--proxy=first", "--disable-proxy"]
    if enable_again:
        flags += ["--http-proxy=last"]
    subprocess.run(["sh", str(workspace / "start.sh"), *flags], env=env, check=True)
    settings = dict(line.split("=", 1) for line in Path(f"{versions_log}.env").read_text().splitlines())
    for key in keys:
        assert settings[key] == ("last" if enable_again and key == "OPENCODE_HTTP_PROXY" else "")


def test_launcher_defaults_leave_dotenv_overrides_to_compose(launcher_workspace):
    workspace, env, args_log, versions_log, _, _ = launcher_workspace
    host_config = Path(env["HOME"]) / ".config/opencode"
    host_config.mkdir(parents=True)
    subprocess.run(
        ["sh", str(workspace / "start.sh"), "--build", "--no-build"], env=env, check=True,
    )
    settings = dict(line.split("=", 1) for line in Path(f"{versions_log}.env").read_text().splitlines())
    assert settings["OPENCODE_CONFIG_SOURCE"] == "<unset>"
    assert settings["OPENCODE_IMAGE"] == "<unset>"
    assert settings["OPENCODE_VERSION"] == "<unset>"
    assert versions_log.read_text().splitlines()[-1] == str(host_config)
    assert len(launcher_calls(args_log)) == 1


@pytest.mark.parametrize("flags,policy", [
    ([], "always"), (["--no-pull"], "never"), (["--pull"], "always"),
    (["--no-pull", "--pull"], "always"),
    (["--pull", "--no-pull"], "never"),
])
@pytest.mark.parametrize("build", [False, True])
def test_launcher_pull_policy(launcher_workspace, flags, policy, build):
    workspace, env, args_log, versions_log, _, _ = launcher_workspace
    env["OPENCODE_IMAGE"] = "ignored:env"
    subprocess.run(
        ["sh", str(workspace / "start.sh"), *(["--build"] if build else []),
         "--image", "custom:cached",
         *flags, "--", "--timeout", "60", "service with spaces"],
        env=env, check=True,
    )
    call = launcher_calls(args_log)[-1]
    assert call[call.index("up"):] == [
        "up", "-d", *(["--no-build"] if build else []),
        "--pull", "never" if build else policy,
        "--timeout", "60", "service with spaces",
    ]
    settings = dict(line.split("=", 1) for line in Path(f"{versions_log}.env").read_text().splitlines())
    assert settings["OPENCODE_IMAGE"] == "custom:cached"


def test_compose_image_defaults_keep_environment_interpolation():
    for name in ("compose.yaml", "compose.runtime.yaml"):
        assert "image: ${OPENCODE_IMAGE:-ghcr.io/hoshinokoji/opencode-runtime:latest}" in (ROOT / name).read_text()
    assert "image: ${OPENCODE_IMAGE:-ghcr.io/hoshinokoji/opencode-runtime:local}" in (ROOT / "compose.build.yaml").read_text()


def test_launcher_accepts_explicit_empty_proxy_values(launcher_workspace):
    workspace, env, _, versions_log, _, _ = launcher_workspace
    env.update(OPENCODE_HTTP_PROXY="inherited", NO_PROXY="inherited")
    subprocess.run(
        ["sh", str(workspace / "start.sh"), "--http-proxy=", "--no-proxy", ""],
        env=env, check=True,
    )
    settings = dict(line.split("=", 1) for line in Path(f"{versions_log}.env").read_text().splitlines())
    assert settings["OPENCODE_HTTP_PROXY"] == ""
    assert settings["NO_PROXY"] == ""


def extract_compose_start_script(compose_name):
    lines = (ROOT / compose_name).read_text().splitlines()
    start = lines.index("      - |") + 1
    body = []
    for line in lines[start:]:
        if line.startswith("        "):
            body.append(line[8:])
        elif line == "":
            body.append("")
        else:
            break
    # Emulate Docker Compose's $$ -> $ unescaping before container execution.
    return "\n".join(body).replace("$$", "$")


def build_agy_startup_stubs(tmp_path, curl_fail=False):
    tools = tmp_path / "stub-bin"
    tools.mkdir()
    curl_log = tmp_path / "curl.log"
    opencode_log = tmp_path / "opencode.log"

    curl = tools / "curl"
    if curl_fail:
        curl.write_text(
            '#!/bin/sh\n'
            'printf "%s\\n" "$*" >> "$CURL_LOG"\n'
            'exit 22\n'
        )
    else:
        curl.write_text(
            '#!/bin/sh\n'
            'printf "%s\\n" "$*" >> "$CURL_LOG"\n'
            'cat <<\'SCRIPT\'\n'
            '#!/bin/bash\n'
            'set -euo pipefail\n'
            'dir="$HOME/.local/bin"\n'
            'while [ "$#" -gt 0 ]; do\n'
            '  case "$1" in\n'
            '    -d|--dir) dir="$2"; shift 2 ;;\n'
            '    *) shift ;;\n'
            '  esac\n'
            'done\n'
            'mkdir -p "$dir"\n'
            'printf "#!/bin/sh\\necho agy-stub\\n" > "$dir/agy"\n'
            'chmod 755 "$dir/agy"\n'
            'SCRIPT\n'
        )
    curl.chmod(0o755)

    opencode = tools / "opencode"
    opencode.write_text(
        '#!/bin/sh\n'
        'printf "%s\\n" "$*" > "$OPENCODE_LOG"\n'
    )
    opencode.chmod(0o755)
    return tools, curl_log, opencode_log


@pytest.mark.parametrize("compose_name", ["compose.runtime.yaml", "compose.yaml"])
def test_compose_startup_installs_persists_and_reuses_agy(tmp_path, compose_name):
    script = extract_compose_start_script(compose_name)
    tools, curl_log, opencode_log = build_agy_startup_stubs(tmp_path)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    agy_skills = tmp_path / "agy-skills"
    (agy_skills / "opencode-subagent").mkdir(parents=True)
    (agy_skills / "opencode-subagent" / "SKILL.md").write_text("---\nname: opencode-subagent\n---\n")
    (agy_skills / "README.md").write_text("not a skill dir\n")
    home.mkdir()
    data.mkdir()

    env = os.environ.copy()
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        OPENCODE_INSTALL_AGY="1",
        OPENCODE_AGY_INSTALL_URL="https://example.invalid/agy/install.sh",
        OPENCODE_AGY_SKILLS_DIR=str(agy_skills),
        PATH=f"{tools}:{env['PATH']}",
        CURL_LOG=str(curl_log),
        OPENCODE_LOG=str(opencode_log),
    )

    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "14096"],
        env=env, check=True, text=True, capture_output=True,
    )
    persisted_bin = data / "opencode" / "agy" / "bin" / "agy"
    persisted_gemini = data / "opencode" / "agy" / "gemini"
    linked_skill = home / ".gemini" / "config" / "skills" / "opencode-subagent"
    assert persisted_bin.is_file()
    assert (home / ".local" / "bin" / "agy").is_symlink()
    assert (home / ".local" / "bin" / "agy").resolve() == persisted_bin.resolve()
    assert (home / ".gemini").is_symlink()
    assert (home / ".gemini").resolve() == persisted_gemini.resolve()
    assert linked_skill.is_symlink()
    assert linked_skill.resolve() == (agy_skills / "opencode-subagent").resolve()
    assert not (home / ".gemini" / "config" / "skills" / "README.md").exists()
    assert curl_log.read_text().splitlines() == ["-fsSL https://example.invalid/agy/install.sh"]
    assert opencode_log.read_text().strip() == "serve --hostname 0.0.0.0 --port 14096"

    # Keep user-added personal skills across container recreation.
    personal_skill = home / ".gemini" / "config" / "skills" / "personal-skill"
    personal_skill.mkdir()
    (personal_skill / "SKILL.md").write_text("custom\n")

    # Simulate container recreation: container layer HOME resets while data volume persists.
    (home / ".local" / "bin" / "agy").unlink()
    (home / ".gemini").unlink()
    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "127.0.0.1", "4096"],
        env=env, check=True, text=True, capture_output=True,
    )
    assert len(curl_log.read_text().splitlines()) == 1
    assert (home / ".local" / "bin" / "agy").resolve() == persisted_bin.resolve()
    assert (home / ".gemini").resolve() == persisted_gemini.resolve()
    assert linked_skill.resolve() == (agy_skills / "opencode-subagent").resolve()
    assert (personal_skill / "SKILL.md").read_text() == "custom\n"
    for rc_name in (".bashrc", ".profile"):
        rc_text = (home / rc_name).read_text()
        assert rc_text.count('export PATH="$HOME/.local/bin:$PATH"') == 1
    assert (home / ".config" / "fish" / "conf.d" / "agy.fish").read_text() == f'fish_add_path -g "{home}/.local/bin"\n'
    if compose_name == "compose.yaml":
        assert 'PATH: "${OPENCODE_HOME:-/home/bun}/.local/bin:' in (ROOT / compose_name).read_text()
    assert opencode_log.read_text().strip() == "serve --hostname 127.0.0.1 --port 4096"


def test_in_container_opencode_subagent_dispatch_script(tmp_path):
    dispatch = ROOT / "config" / "agy" / "skills" / "opencode-subagent" / "scripts" / "dispatch.sh"
    assert dispatch.is_file()
    assert os.access(dispatch, os.X_OK)

    tools = tmp_path / "stub-bin"
    tools.mkdir()
    args_log = tmp_path / "args.log"
    opencode = tools / "opencode"
    opencode.write_text(
        '#!/bin/sh\n'
        'printf "%s\\0" "$@" > "$ARGS_LOG"\n'
        'printf \'%s\\n\' \'{"type":"step_start","sessionID":"ses_test_001","part":{"type":"step-start"}}\'\n'
        'printf \'%s\\n\' \'{"type":"tool_use","sessionID":"ses_test_001","part":{"tool":"shell"}}\'\n'
        'printf \'%s\\n\' \'{"type":"text","sessionID":"ses_test_001","part":{"text":"DISPATCH_OK"}}\'\n'
        'printf \'%s\\n\' \'{"type":"step_finish","sessionID":"ses_test_001","part":{"tokens":{"input":120,"output":8,"reasoning":2}}}\'\n'
    )
    opencode.chmod(0o755)

    env = os.environ.copy()
    env.update(
        PATH=f"{tools}:{env['PATH']}",
        OPENCODE_PORT="14096",
        ARGS_LOG=str(args_log),
    )

    prompt = "Line 1 with 'single' and \"double\" quotes\nLine 2 with `backticks` and $HOME"
    result = subprocess.run(
        [str(dispatch), "-a", "general", "--auto"],
        input=prompt, env=env, text=True, capture_output=True, check=True,
    )
    recorded = args_log.read_bytes().rstrip(b"\0").decode().split("\0")
    assert recorded == [
        "run", "--format", "json",
        "--server", "http://127.0.0.1:14096",
        "--archived",
        "--agent", "general",
        "--auto",
        "--", prompt,
    ]
    assert "agent: general | model: agent-default" in result.stdout
    assert "session_id: ses_test_001" in result.stdout
    assert "tools_used: shell" in result.stdout
    assert "tokens: in=120 out=8 reasoning=2" in result.stdout
    assert "DISPATCH_OK" in result.stdout

    # Explicit -m is forwarded verbatim without any implicit fallback.
    subprocess.run(
        [str(dispatch), "-a", "general", "-m", "openai/gpt-6.2-astra-fast", "check"],
        env=env, text=True, capture_output=True, check=True,
    )
    recorded_explicit = args_log.read_bytes().rstrip(b"\0").decode().split("\0")
    assert recorded_explicit == [
        "run", "--format", "json",
        "--server", "http://127.0.0.1:14096",
        "--archived",
        "--agent", "general",
        "--model", "openai/gpt-6.2-astra-fast",
        "--", "check",
    ]

    # Continuing a session should not inject a --model flag either.
    subprocess.run(
        [str(dispatch), "-s", "ses_test_001", "follow up"],
        env=env, text=True, capture_output=True, check=True,
    )
    recorded_follow = args_log.read_bytes().rstrip(b"\0").decode().split("\0")
    assert "--model" not in recorded_follow
    assert recorded_follow == [
        "run", "--format", "json",
        "--server", "http://127.0.0.1:14096",
        "--archived",
        "--session", "ses_test_001",
        "--", "follow up",
    ]


def test_in_container_opencode_subagent_dispatch_json_mode(tmp_path):
    dispatch = ROOT / "config" / "agy" / "skills" / "opencode-subagent" / "scripts" / "dispatch.sh"
    tools = tmp_path / "stub-bin"
    tools.mkdir()
    opencode = tools / "opencode"
    opencode.write_text(
        '#!/bin/sh\n'
        'if [ "${STUB_FAIL:-0}" = "1" ]; then\n'
        '  printf \'%s\\n\' \'non-json warning line\'\n'
        '  printf \'%s\\n\' \'{"type":"error","sessionID":"ses_err_001","error":{"message":"boom"}}\'\n'
        '  exit 1\n'
        'fi\n'
        'printf \'%s\\n\' \'{"type":"step_start","sessionID":"ses_json_001","part":{"type":"step-start"}}\'\n'
        'printf \'%s\\n\' \'{"type":"tool_use","sessionID":"ses_json_001","part":{"tool":"read"}}\'\n'
        'printf \'%s\\n\' \'{"type":"text","sessionID":"ses_json_001","part":{"text":"你好，结构化输出"}}\'\n'
        'printf \'%s\\n\' \'{"type":"step_finish","sessionID":"ses_json_001","part":{"tokens":{"input":50,"output":12,"reasoning":3}}}\'\n'
    )
    opencode.chmod(0o755)

    env = os.environ.copy()
    env["PATH"] = f"{tools}:{env['PATH']}"

    res = subprocess.run(
        [str(dispatch), "-a", "general", "--json", "hello"],
        env=env, text=True, capture_output=True, check=True,
    )
    assert res.stderr == ""
    data = json.loads(res.stdout)
    assert data == {
        "ok": True,
        "exit_code": 0,
        "agent": "general",
        "model": None,
        "session_id": "ses_json_001",
        "text": "你好，结构化输出",
        "tools_used": ["read"],
        "tokens": {"input": 50, "output": 12, "reasoning": 3},
        "errors": [],
        "raw_output": [],
    }

    # Failure preserves non-zero exit code while keeping stdout pure JSON.
    fail_env = env.copy()
    fail_env["STUB_FAIL"] = "1"
    fail = subprocess.run(
        [str(dispatch), "-m", "openai/gpt-6.2-sol-fast", "--json", "fail please"],
        env=fail_env, text=True, capture_output=True,
    )
    assert fail.returncode == 1
    assert fail.stderr == ""
    fail_data = json.loads(fail.stdout)
    assert fail_data == {
        "ok": False,
        "exit_code": 1,
        "agent": None,
        "model": "openai/gpt-6.2-sol-fast",
        "session_id": "ses_err_001",
        "text": "",
        "tools_used": [],
        "tokens": {"input": 0, "output": 0, "reasoning": 0},
        "errors": [{"type": "error", "sessionID": "ses_err_001", "error": {"message": "boom"}}],
        "raw_output": ["non-json warning line"],
    }

    # Python fallback path produces identical JSON output when bun is absent.
    py_only_bin = tmp_path / "py-only-bin"
    py_only_bin.mkdir()
    for cmd_name in ("opencode",):
        (py_only_bin / cmd_name).symlink_to(tools / cmd_name)
    for cmd_name in ("bash", "sh", "cat", "mktemp", "rm", "python3"):
        found = shutil.which(cmd_name)
        if found:
            (py_only_bin / cmd_name).symlink_to(found)
    py_env = env.copy()
    py_env["PATH"] = str(py_only_bin)
    py_res = subprocess.run(
        [str(dispatch), "-a", "general", "--json", "hello"],
        env=py_env, text=True, capture_output=True, check=True,
    )
    assert json.loads(py_res.stdout) == data

    # --json and --raw are mutually exclusive.
    conflict = subprocess.run(
        [str(dispatch), "--json", "--raw", "hello"],
        env=env, text=True, capture_output=True,
    )
    assert conflict.returncode == 2
    assert "--json and --raw" in conflict.stderr


@pytest.mark.parametrize("compose_name,expected_space", [
    ("compose.runtime.yaml", "shared"),
    ("compose.yaml", "both"),
])
def test_compose_startup_syncs_agy_memory_mcp_and_hooks(tmp_path, compose_name, expected_space):
    if shutil.which("bun") is None:
        pytest.skip("bun is required to test agy memory config sync")
    script = extract_compose_start_script(compose_name)
    tools, _, opencode_log = build_agy_startup_stubs(tmp_path)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    profile = tmp_path / "profile-source"
    mem_root = tmp_path / "memory-root"
    (profile / "memory-mcp" / "node_modules" / "@modelcontextprotocol" / "server").mkdir(parents=True)
    (profile / "memory-mcp" / "server.js").write_text("// stub\n")
    (profile / "memory-plugin").mkdir(parents=True)
    (profile / "memory-plugin" / "cli.js").write_text("// stub\n")
    home.mkdir()
    data.mkdir()
    mem_root.mkdir()

    # Pre-seed user-managed MCP server and hook to verify non-destructive merge.
    persisted_cfg = data / "opencode" / "agy" / "gemini" / "config"
    persisted_cfg.mkdir(parents=True)
    (persisted_cfg / "mcp_config.json").write_text(json.dumps({
        "mcpServers": {"custom-tool": {"command": "echo", "args": ["hi"]}},
    }))
    (persisted_cfg / "hooks.json").write_text(json.dumps({
        "custom-hook": {"enabled": True},
    }))

    env = os.environ.copy()
    env.pop("OPENCODE_AGY_MEMORY_SPACE", None)
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        OPENCODE_INSTALL_AGY="1",
        OPENCODE_PROFILE_INPUT=str(profile),
        MEMORY_ROOT=str(mem_root),
        PATH=f"{tools}:{env['PATH']}",
        CURL_LOG=str(tmp_path / "curl.log"),
        OPENCODE_LOG=str(opencode_log),
    )

    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "14096"],
        env=env, check=True, text=True, capture_output=True,
    )
    mcp_cfg = json.loads((home / ".gemini" / "config" / "mcp_config.json").read_text())
    assert mcp_cfg["mcpServers"]["custom-tool"] == {"command": "echo", "args": ["hi"]}
    assert mcp_cfg["mcpServers"]["workspace-memory"] == {
        "command": "bun",
        "args": ["--no-install", str(profile / "memory-mcp" / "server.js"), "--space", expected_space],
        "env": {"MEMORY_ROOT": str(mem_root)},
        "tools": {
            "memory_recall": {"eager": True},
            "memory_search": {"eager": True},
            "memory_read": {"eager": True},
        },
    }

    hooks_cfg = json.loads((home / ".gemini" / "config" / "hooks.json").read_text())
    assert hooks_cfg["custom-hook"] == {"enabled": True}
    boot = hooks_cfg["workspace-memory-boot"]
    assert boot["enabled"] is True
    assert boot["SessionStart"][0]["timeout"] == 5
    assert f"--root '{mem_root}' --space '{expected_space}'" in boot["SessionStart"][0]["command"]
    assert str(profile / "memory-plugin" / "cli.js") in boot["SessionStart"][0]["command"]


def test_compose_startup_continues_when_agy_download_fails(tmp_path):
    script = extract_compose_start_script("compose.runtime.yaml")
    tools, curl_log, opencode_log = build_agy_startup_stubs(tmp_path, curl_fail=True)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    home.mkdir()
    data.mkdir()

    env = os.environ.copy()
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        OPENCODE_INSTALL_AGY="1",
        PATH=f"{tools}:{env['PATH']}",
        CURL_LOG=str(curl_log),
        OPENCODE_LOG=str(opencode_log),
    )

    result = subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "4096"],
        env=env, check=True, text=True, capture_output=True,
    )
    assert "warning: failed to download agy installer" in result.stderr
    assert not (home / ".local" / "bin" / "agy").exists()
    assert opencode_log.read_text().strip() == "serve --hostname 0.0.0.0 --port 4096"


def test_compose_startup_skips_agy_when_disabled(tmp_path):
    script = extract_compose_start_script("compose.runtime.yaml")
    tools, curl_log, opencode_log = build_agy_startup_stubs(tmp_path)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    home.mkdir()
    data.mkdir()

    env = os.environ.copy()
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        OPENCODE_INSTALL_AGY="0",
        PATH=f"{tools}:{env['PATH']}",
        CURL_LOG=str(curl_log),
        OPENCODE_LOG=str(opencode_log),
    )

    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "4096"],
        env=env, check=True, text=True, capture_output=True,
    )
    assert not curl_log.exists()
    assert not (home / ".gemini").exists()
    assert not (home / ".local" / "bin" / "agy").exists()
    assert opencode_log.read_text().strip() == "serve --hostname 0.0.0.0 --port 4096"


@pytest.mark.parametrize("compose_name,port", [
    ("compose.runtime.yaml", "4098"),
    ("compose.yaml", "14098"),
])
def test_compose_startup_launches_agy_web_when_enabled(tmp_path, compose_name, port):
    if shutil.which("bun") is None:
        pytest.skip("bun is required to test agy-web launch")
    script = extract_compose_start_script(compose_name)
    tools, _, opencode_log = build_agy_startup_stubs(tmp_path)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    workdir = tmp_path / "project-cwd"
    web_args_log = tmp_path / "agy-web.args"
    web_script = tmp_path / "agy-web-stub.js"
    web_script.write_text(
        'const fs = require("fs");\n'
        'fs.writeFileSync(process.env.AGY_WEB_ARGS_LOG, process.argv.slice(2).join(" ") + "\\n" + process.env.PATH);\n'
    )
    home.mkdir()
    data.mkdir()
    workdir.mkdir()

    env = os.environ.copy()
    env.pop("OPENCODE_WORKING_DIR", None)
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        OPENCODE_INSTALL_AGY="1",
        OPENCODE_AGY_WEB="1",
        OPENCODE_AGY_WEB_HOST="0.0.0.0",
        OPENCODE_AGY_WEB_PORT=port,
        OPENCODE_AGY_WEB_SCRIPT=str(web_script),
        AGY_WEB_ARGS_LOG=str(web_args_log),
        PATH=f"{tools}:{env['PATH']}",
        CURL_LOG=str(tmp_path / "curl.log"),
        OPENCODE_LOG=str(opencode_log),
    )

    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "14096"],
        cwd=workdir, env=env, check=True, text=True, capture_output=True,
    )
    # Wait briefly for the background stub process to flush its args file.
    import time
    for _ in range(30):
        if web_args_log.exists() and web_args_log.read_text():
            break
        time.sleep(0.05)
    args_line, path_line = web_args_log.read_text().splitlines()
    assert args_line == f"--host 0.0.0.0 --port {port} --cwd {workdir}"
    assert path_line.startswith(f"{home}/.local/bin:")
    assert opencode_log.read_text().strip() == "serve --hostname 0.0.0.0 --port 14096"


@pytest.mark.parametrize("enabled", [False, True])
def test_compose_startup_launches_agy_bridge_when_enabled(tmp_path, enabled):
    if shutil.which("bun") is None:
        pytest.skip("bun is required to test agy-bridge launch")
    script = extract_compose_start_script("compose.yaml")
    tools, _, opencode_log = build_agy_startup_stubs(tmp_path)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    workdir = tmp_path / "project-cwd"
    bridge_args_log = tmp_path / "agy-bridge.args"
    bridge_script = tmp_path / "agy-bridge-stub.js"
    bridge_script.write_text(
        'const fs = require("fs");\n'
        'fs.writeFileSync(\n'
        '  process.env.AGY_BRIDGE_ARGS_LOG,\n'
        '  process.argv.slice(2).join(" ") + "\\n" + (process.env.AGY_BRIDGE_TOKEN || "") + "\\n" + process.env.PATH\n'
        ');\n'
    )
    home.mkdir()
    data.mkdir()
    workdir.mkdir()

    env = os.environ.copy()
    env.pop("OPENCODE_WORKING_DIR", None)
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        OPENCODE_INSTALL_AGY="1",
        OPENCODE_AGY_WEB="0",
        OPENCODE_AGY_BRIDGE="1" if enabled else "0",
        OPENCODE_AGY_BRIDGE_HOST="0.0.0.0",
        OPENCODE_AGY_BRIDGE_PORT="14105",
        OPENCODE_AGY_BRIDGE_TOKEN="secret-bridge-token",
        OPENCODE_AGY_BRIDGE_SCRIPT=str(bridge_script),
        AGY_BRIDGE_ARGS_LOG=str(bridge_args_log),
        PATH=f"{tools}:{env['PATH']}",
        CURL_LOG=str(tmp_path / "curl.log"),
        OPENCODE_LOG=str(opencode_log),
    )

    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "14096"],
        cwd=workdir, env=env, check=True, text=True, capture_output=True,
    )
    import time
    if enabled:
        for _ in range(30):
            if bridge_args_log.exists() and bridge_args_log.read_text():
                break
            time.sleep(0.05)
        args_line, token_line, path_line = bridge_args_log.read_text().splitlines()
        assert args_line == "agy-bridge --host 0.0.0.0 --port 14105"
        assert token_line == "secret-bridge-token"
        assert path_line.startswith(f"{home}/.local/bin:")
    else:
        time.sleep(0.15)
        assert not bridge_args_log.exists()
    assert opencode_log.read_text().strip() == "serve --hostname 0.0.0.0 --port 14096"


@pytest.mark.parametrize("compose_name", ["compose.runtime.yaml", "compose.yaml"])
def test_compose_startup_persists_git_config_and_credentials(tmp_path, compose_name):
    script = extract_compose_start_script(compose_name)
    tools, _, opencode_log = build_agy_startup_stubs(tmp_path)
    home = tmp_path / "home"
    data = tmp_path / "opencode-data"
    home.mkdir()
    data.mkdir()

    env = os.environ.copy()
    env.update(
        HOME=str(home),
        XDG_CONFIG_HOME=str(home / ".config"),
        XDG_DATA_HOME=str(data),
        GIT_CONFIG_GLOBAL=str(data / "opencode" / "git" / "config"),
        OPENCODE_INSTALL_AGY="0",
        PATH=f"{tools}:{env['PATH']}",
        OPENCODE_LOG=str(opencode_log),
    )

    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "14096"],
        env=env, check=True, text=True, capture_output=True,
    )

    git_dir = data / "opencode" / "git"
    git_xdg = home / ".config" / "git"
    cred_file = git_dir / "credentials"
    assert git_dir.is_dir()
    assert (git_dir.stat().st_mode & 0o777) == 0o700
    assert cred_file.is_file()
    assert (cred_file.stat().st_mode & 0o777) == 0o600
    assert git_xdg.is_symlink()
    assert git_xdg.resolve() == git_dir.resolve()
    if compose_name == "compose.runtime.yaml":
        assert (
            'GIT_CONFIG_GLOBAL: "${OPENCODE_HOME:-/home/bun}/.local/share/opencode/git/config"'
            in (ROOT / compose_name).read_text()
        )

    subprocess.run(["git", "config", "--global", "credential.helper", "store"], env=env, check=True)
    subprocess.run(
        ["git", "credential", "approve"],
        input="protocol=https\nhost=example.test\nusername=alice\npassword=token123\n\n",
        text=True, env=env, check=True,
    )
    assert not (home / ".gitconfig").exists()
    assert not (home / ".git-credentials").exists()
    assert "helper = store" in (git_dir / "config").read_text()
    assert "https://alice:token123@example.test" in cred_file.read_text()

    # Simulate container recreation: wipe ephemeral HOME, keep opencode-data volume.
    shutil.rmtree(home)
    home.mkdir()
    subprocess.run(
        ["sh", "-eu", "-c", script, "opencode-start", "0.0.0.0", "14096"],
        env=env, check=True, text=True, capture_output=True,
    )
    assert git_xdg.is_symlink()
    assert git_xdg.resolve() == git_dir.resolve()
    helper = subprocess.run(
        ["git", "config", "--global", "--get", "credential.helper"],
        env=env, check=True, text=True, capture_output=True,
    ).stdout.strip()
    assert helper == "store"
    filled = subprocess.run(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=example.test\n\n",
        text=True, env=env, check=True, capture_output=True,
    ).stdout
    assert "username=alice" in filled
    assert "password=token123" in filled
