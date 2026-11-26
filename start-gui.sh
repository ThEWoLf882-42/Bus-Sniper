#!/usr/bin/env bash
# Linux: update from GitHub, then start the Bus Sniper GUI (opens in your browser).
# Run with: bash start-gui.sh
# A file named .no-auto-update in this folder turns the update off.
#
# Everything runs from main(), which bash reads in full before starting:
# the update may replace this very file while it runs.

main() {
  cd "$(dirname "$0")" || exit 1
  local setup_only=false
  case "${1:-}" in
    --setup-node) setup_only=true ;;
    '') update ;;
    *) echo 'Usage: bash start-gui.sh [--setup-node]' >&2; exit 1 ;;
  esac
  if ! ensure_node; then
    echo 'Node setup failed. See the error above and retry with bash start-gui.sh --setup-node.' >&2
    exit 1
  fi
  if "$setup_only"; then
    printf 'Node %s is ready at %s\n' "$(node --version)" "$(command -v node)"
    return
  fi
  exec node gui.mjs
}

ensure_node() {
  usable_node && return 0

  if [ -z "${NVM_DIR:-}" ]; then
    if [ -n "${XDG_CONFIG_HOME:-}" ] && { [ -s "$XDG_CONFIG_HOME/nvm/nvm.sh" ] || [ ! -s "$HOME/.nvm/nvm.sh" ]; }; then
      NVM_DIR="$XDG_CONFIG_HOME/nvm"
    else
      NVM_DIR="$HOME/.nvm"
    fi
  fi
  export NVM_DIR

  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    install_nvm || return 1
  fi
  if ! . "$NVM_DIR/nvm.sh" --no-use || ! command -v nvm >/dev/null; then
    printf 'Could not load nvm from %s/nvm.sh\n' "$NVM_DIR" >&2
    return 1
  fi

  if ! nvm use --silent default >/dev/null 2>&1 || ! usable_node; then
    if ! nvm use --silent 22 >/dev/null 2>&1; then
      echo 'Installing Node.js 22 with nvm...'
      nvm install 22 || return 1
    fi
    usable_node || return 1
    nvm alias default 22 || return 1
  fi
  printf 'To enable Node in an already-open terminal, run: . %q\n' "$NVM_DIR/nvm.sh"
}

usable_node() {
  local major
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
  [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 22 ]
}

install_nvm() (
  local installer url='https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh'
  echo 'Installing nvm for your user account...'
  installer=$(mktemp "${TMPDIR:-/tmp}/bus-nvm.XXXXXX") || return 1
  trap 'rm -f -- "$installer"' EXIT
  if command -v curl >/dev/null; then
    curl --fail --silent --show-error --location --proto '=https' --connect-timeout 15 --max-time 120 "$url" -o "$installer" || return 1
  elif command -v wget >/dev/null; then
    wget --https-only --timeout=30 --tries=2 -O "$installer" "$url" || return 1
  else
    echo 'Automatic nvm setup needs curl or wget.' >&2
    return 1
  fi

  mkdir -p -- "$NVM_DIR" || return 1
  # Give the official installer a startup file for fresh Bash/Zsh accounts.
  if [ -z "${PROFILE:-}" ]; then
    case "${SHELL##*/}" in
      bash) PROFILE="$HOME/.bashrc" ;;
      zsh) PROFILE="${ZDOTDIR:-$HOME}/.zshrc" ;;
    esac
    if [ -n "${PROFILE:-}" ]; then
      [ -e "$PROFILE" ] || touch -- "$PROFILE" || return 1
      export PROFILE
    fi
  fi
  METHOD=script bash "$installer" && [ -s "$NVM_DIR/nvm.sh" ]
)

update() {
  [ -e .no-auto-update ] || [ ! -d .git ] && return
  command -v git >/dev/null 2>&1 || { echo "git is not installed - skipping the update."; return; }
  echo "Checking for updates..."
  local before after
  before=$(git rev-parse HEAD 2>/dev/null)
  if GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=15 pull --ff-only --quiet 2>/dev/null; then
    after=$(git rev-parse HEAD)
    if [ "$before" = "$after" ]; then echo "Already up to date."
    else echo "Updated:"; git --no-pager log --format='  - %s' "$before..$after"; fi
  else
    echo "Could not update (offline, or files changed here) - starting the current version."
  fi
  echo
}

main "$@"; exit $?
