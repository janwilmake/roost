#!/bin/bash
# Starts Claude Code on one profile (a Claude Code config folder), the way claude-team-proxy's `claude @name` does: it
# drops every variable that would replace that login (keys, tokens, other endpoints, cloud providers), and turns off
# /feedback and error reports, which upload the conversation. A folder that is no profile stops it: Claude Code would
# make a new, empty login there.
# Usage: claude-on.sh <profile folder, ~/.claude-<name>> [claude arguments…]
set -u
dir="${1:-}"
[ $# -gt 0 ] && shift
name="${dir##*/.claude-}"
if [ "$name" = "$dir" ] || [ "$name" = personal ] || ! [[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]] || [ ! -d "$dir" ]; then
  printf 'claude-on.sh: %s is no Claude profile (~/.claude-<name>). Nothing started.\n' "${dir:-(none)}" >&2
  exit 1
fi
# Started from inside a session on another login: don't stay attached to it.
if [ -n "${CLAUDECODE:-}" ] && [ "${CLAUDE_CONFIG_DIR:-}" != "$dir" ]; then
  for v in $(compgen -e); do case "$v" in CLAUDECODE | CLAUDE_CODE_*) unset "$v" ;; esac; done
fi
for v in $(compgen -e); do
  case "$v" in ANTHROPIC_* | CLAUDE_CODE_OAUTH_* | CLAUDE_CODE_USE_* | CLAUDE_SECURESTORAGE_CONFIG_DIR) unset "$v" ;; esac
done
export CLAUDE_CONFIG_DIR="$dir"
export DISABLE_FEEDBACK_COMMAND=1 CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 DISABLE_ERROR_REPORTING=1
exec claude "$@"
