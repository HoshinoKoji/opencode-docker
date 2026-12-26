#!/bin/sh
set -eu

usage() {
    cat <<'EOF'
Usage: ./start.sh [OPTIONS] [-- COMPOSE_UP_ARGUMENTS...]

Start the container workspace using explicit CLI flags only. Host environment
variables for ports, images, versions, paths, credentials, and proxies are
ignored; repeated flags are applied in order (last wins).

  -h, --help                Show this help without starting anything
  --build                   Build from source before starting (default: off)
  --no-build                Disable source building
  --pull                    Always pull the runtime image (default)
  --no-pull                 Never pull the runtime image (use cached image)
  --proxy URL               Set both HTTP and HTTPS proxies
  --http-proxy URL          Set HTTP proxy
  --https-proxy URL         Set HTTPS proxy
  --all-proxy URL           Set ALL_PROXY
  --no-proxy HOSTS          Set NO_PROXY (comma-separated bypass list)
  --disable-proxy           Clear all proxy flags
  --port PORT               Set OpenCode server port (default: 14096)
  --agy-web-port PORT       Set agy-web server port (default: 14098)
  --agy-web                 Enable agy-web LAN UI (default)
  --no-agy-web              Disable agy-web LAN UI
  --agy-bridge              Enable OpenAI-compatible agy-bridge HTTP server (default: off)
  --no-agy-bridge           Disable agy-bridge HTTP server
  --agy-bridge-port PORT    Set agy-bridge server port (default: 14105)
  --agy-bridge-host ADDR    Set agy-bridge listen address (default: --bind)
  --agy-bridge-token TOKEN  Set agy-bridge Bearer token
  --agy-bridge-script PATH  Override agy-bridge CLI script path inside container
  --bind ADDRESS            Set listen/bind address (default: 0.0.0.0)
  --image IMAGE             Set runtime image (default: runtime:latest;
                            source builds use runtime:local)
  --opencode-version VER    Override OpenCode CLI version (default: versions.env)
  --bun-version VER         Override source-build Bun version (default: versions.env)
  --uv-version VER          Override source-build uv version (default: versions.env)
  --config-source DIR       Set shared config source (default: host
                            ~/.config/opencode if present, else config/opencode)
  --skills-source DIR       Set shared skills source (default: config/skills)
  --agy-skills-source DIR   Set agy skills source (default: config/agy/skills)
  --agy-web-source DIR      Set agy-web source (default: agy-web)
  --username USER           Set server basic-auth username
  --password PASS           Set server basic-auth password (default: opencode)

Value flags accept --flag VALUE or --flag=VALUE. Proxy values may be empty.
Relative source paths are resolved against this repository.
Use -- before Docker Compose up options or service names.
Source builds start with --no-build --pull never, regardless of pull flags.

Examples:
  ./start.sh --proxy http://127.0.0.1:7890 --build
  ./start.sh --bind 127.0.0.1 --port=8090 --agy-web-port=8092
  ./start.sh --build -- --wait --timeout 60
EOF
}

fail() {
    printf 'start.sh: %s\nTry ./start.sh --help\n' "$1" >&2
    exit 2
}

validate_port() {
    flag_name=$1
    port_value=$2
    case "$port_value" in *[!0-9]*) fail "invalid $flag_name: $port_value" ;; esac
    [ "${#port_value}" -le 5 ] && [ "$port_value" -ge 1 ] && [ "$port_value" -le 65535 ] \
        || fail "$flag_name must be between 1 and 65535"
}

# Ignore host environment overrides; configure solely through CLI flags and
# repository defaults (versions.env / compose defaults).
unset \
    BUN_VERSION UV_VERSION OPENCODE_VERSION OPENCODE_DEFAULT_VERSION \
    OPENCODE_PORT OPENCODE_BIND_ADDRESS OPENCODE_IMAGE \
    OPENCODE_CONFIG_SOURCE OPENCODE_DEFAULT_CONFIG_SOURCE \
    OPENCODE_SKILLS_SOURCE OPENCODE_AGY_SKILLS_SOURCE OPENCODE_AGY_WEB_SOURCE \
    OPENCODE_AGY_WEB OPENCODE_AGY_WEB_PORT OPENCODE_AGY_WEB_HOST \
    OPENCODE_AGY_BRIDGE OPENCODE_AGY_BRIDGE_PORT OPENCODE_AGY_BRIDGE_HOST \
    OPENCODE_AGY_BRIDGE_TOKEN OPENCODE_AGY_BRIDGE_SCRIPT \
    OPENCODE_AGY_MEMORY_SPACE OPENCODE_INSTALL_AGY OPENCODE_AGY_INSTALL_URL \
    OPENCODE_HOME OPENCODE_WORKING_DIR MEMORY_ROOT MEMORY_BACKEND \
    OPENCODE_SERVER_USERNAME OPENCODE_SERVER_PASSWORD \
    OPENCODE_HTTP_PROXY OPENCODE_HTTPS_PROXY \
    HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY \
    http_proxy https_proxy all_proxy no_proxy

build=false
pull_policy=always
opencode_version_flag=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        -h|--help) usage; exit 0 ;;
        --) shift; break ;;
        --build|--build=true) build=true; shift; continue ;;
        --no-build|--build=false) build=false; shift; continue ;;
        --pull) pull_policy=always; shift; continue ;;
        --no-pull) pull_policy=never; shift; continue ;;
        --agy-web) export OPENCODE_AGY_WEB=1; shift; continue ;;
        --no-agy-web) export OPENCODE_AGY_WEB=0; shift; continue ;;
        --agy-bridge) export OPENCODE_AGY_BRIDGE=1; shift; continue ;;
        --no-agy-bridge) export OPENCODE_AGY_BRIDGE=0; shift; continue ;;
        --disable-proxy)
            export OPENCODE_HTTP_PROXY= OPENCODE_HTTPS_PROXY=
            export HTTP_PROXY= HTTPS_PROXY= ALL_PROXY= NO_PROXY=
            export http_proxy= https_proxy= all_proxy= no_proxy=
            shift; continue ;;
        --proxy|--proxy=*|--http-proxy|--http-proxy=*|--https-proxy|--https-proxy=*|\
        --all-proxy|--all-proxy=*|--no-proxy|--no-proxy=*|\
        --port|--port=*|--agy-web-port|--agy-web-port=*|--bind|--bind=*|\
        --agy-bridge-port|--agy-bridge-port=*|--agy-bridge-host|--agy-bridge-host=*|\
        --agy-bridge-token|--agy-bridge-token=*|--agy-bridge-script|--agy-bridge-script=*|\
        --image|--image=*|--opencode-version|--opencode-version=*|\
        --bun-version|--bun-version=*|--uv-version|--uv-version=*|\
        --config-source|--config-source=*|--skills-source|--skills-source=*|\
        --agy-skills-source|--agy-skills-source=*|--agy-web-source|--agy-web-source=*|\
        --username|--username=*|--password|--password=*)
            option=${1%%=*}
            case "$1" in
                *=*) value=${1#*=}; shift ;;
                *)
                    [ "$#" -ge 2 ] || fail "$option requires a value"
                    case "$2" in --*|-h) fail "$option requires a value" ;; esac
                    value=$2; shift 2 ;;
            esac
            case "$option" in
                --proxy) export OPENCODE_HTTP_PROXY="$value" OPENCODE_HTTPS_PROXY="$value" ;;
                --http-proxy) export OPENCODE_HTTP_PROXY="$value" ;;
                --https-proxy) export OPENCODE_HTTPS_PROXY="$value" ;;
                --all-proxy) export ALL_PROXY="$value" ;;
                --no-proxy) export NO_PROXY="$value" ;;
                *)
                    [ -n "$value" ] || fail "$option requires a non-empty value"
                    case "$option" in
                        --port)
                            validate_port port "$value"
                            export OPENCODE_PORT="$value" ;;
                        --agy-web-port)
                            validate_port agy-web-port "$value"
                            export OPENCODE_AGY_WEB_PORT="$value" ;;
                        --agy-bridge-port)
                            validate_port agy-bridge-port "$value"
                            export OPENCODE_AGY_BRIDGE_PORT="$value" ;;
                        --agy-bridge-host) export OPENCODE_AGY_BRIDGE_HOST="$value" ;;
                        --agy-bridge-token) export OPENCODE_AGY_BRIDGE_TOKEN="$value" ;;
                        --agy-bridge-script) export OPENCODE_AGY_BRIDGE_SCRIPT="$value" ;;
                        --bind) export OPENCODE_BIND_ADDRESS="$value" ;;
                        --image) export OPENCODE_IMAGE="$value" ;;
                        --opencode-version)
                            opencode_version_flag=true
                            export OPENCODE_VERSION="$value" ;;
                        --bun-version) export BUN_VERSION="$value" ;;
                        --uv-version) export UV_VERSION="$value" ;;
                        --config-source) export OPENCODE_CONFIG_SOURCE="$value" ;;
                        --skills-source) export OPENCODE_SKILLS_SOURCE="$value" ;;
                        --agy-skills-source) export OPENCODE_AGY_SKILLS_SOURCE="$value" ;;
                        --agy-web-source) export OPENCODE_AGY_WEB_SOURCE="$value" ;;
                        --username) export OPENCODE_SERVER_USERNAME="$value" ;;
                        --password) export OPENCODE_SERVER_PASSWORD="$value" ;;
                    esac ;;
            esac ;;
        *) fail "unknown argument: $1 (Compose arguments must follow --)" ;;
    esac
done

workspace=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p "$workspace/projects"

# Pinned tool versions. versions.env only assigns defaults, so explicit CLI
# overrides set above survive.
if [ -f "$workspace/versions.env" ]; then
    set -a
    . "$workspace/versions.env"
    set +a
fi
# Guarantee the pins are visible to Compose's build-arg interpolation even if a
# shell does not export parameter-expansion assignments.
export BUN_VERSION UV_VERSION
# Keep Compose's .env precedence: only an explicit CLI pin overrides .env.
# The checkout default is passed separately, and also used by source builds.
OPENCODE_DEFAULT_VERSION=$OPENCODE_VERSION
export OPENCODE_DEFAULT_VERSION
if [ "$opencode_version_flag" = true ]; then
    export OPENCODE_VERSION
else
    unset OPENCODE_VERSION
fi

# Run as the host user so mounted files keep the expected ownership. The image
# entrypoint drops from root to these ids and owns only container state.
OPENCODE_UID=$(id -u)
OPENCODE_GID=$(id -g)
export OPENCODE_UID OPENCODE_GID

# Git commit identity inside the container.
GIT_AUTHOR_NAME=$(git config --global --get user.name || true)
GIT_AUTHOR_EMAIL=$(git config --global --get user.email || true)
export GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL
GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME
GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL
export GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL

# All instances can share the host's global preferences. The chat profile is a
# separate native configuration overlay declared by compose.yaml.
# A separate fallback lets Compose's .env supply OPENCODE_CONFIG_SOURCE.
# Compose resolves relative bind sources against the repository directory.
if [ -d "$HOME/.config/opencode" ]; then
    OPENCODE_DEFAULT_CONFIG_SOURCE="$HOME/.config/opencode"
else
    OPENCODE_DEFAULT_CONFIG_SOURCE="$workspace/config/opencode"
fi
export OPENCODE_DEFAULT_CONFIG_SOURCE

# build args interpolate from versions.env (or CLI flags); the running container
# receives only explicit proxy flags (not inherited host proxy env vars).
if [ "$build" = true ]; then
    compose_local() {
        if [ -f "$workspace/compose.override.yaml" ]; then
            docker compose --project-directory "$workspace" \
                -f "$workspace/compose.yaml" \
                -f "$workspace/compose.build.yaml" \
                -f "$workspace/compose.override.yaml" "$@"
        else
            docker compose --project-directory "$workspace" \
                -f "$workspace/compose.yaml" \
                -f "$workspace/compose.build.yaml" "$@"
        fi
    }

    # Compose 5.6.0 does not forward network.host as a Bake --allow grant.
    # Let Compose resolve interpolation, extends, proxy args, and overrides;
    # then run that exact definition with an explicit, narrowly scoped grant.
    bake_file=$(mktemp)
    trap 'rm -f "$bake_file"' EXIT
    trap 'exit 1' HUP INT TERM
    compose_local build --print opencode > "$bake_file"
    docker buildx bake --file "$bake_file" \
        --allow=network.host --allow="fs.read=$workspace" --load opencode
    rm -f "$bake_file"
    trap - EXIT HUP INT TERM

    # Only arguments following -- remain, with their quoting preserved.
    compose_local up -d --no-build --pull never "$@"
    exit
fi

# No explicit files: Compose discovers compose.yaml and compose.override.yaml.
exec docker compose --project-directory "$workspace" up -d --pull "$pull_policy" "$@"
