#!/bin/bash
# Starts Claude Code on one profile (a Claude Code config folder), the way claude-team-proxy's `claude @name` does: it
# drops every variable that would replace that login (keys, tokens, other endpoints, cloud providers), and turns off
# /feedback and error reports, which upload the conversation.
# Usage: claude-on.sh <profile folder> [claude arguments…]
set -u
dir="$1"
shift
for v in $(compgen -e); do
  case "$v" in ANTHROPIC_* | CLAUDE_CODE_OAUTH_* | CLAUDE_CODE_USE_* | CLAUDE_SECURESTORAGE_CONFIG_DIR) unset "$v" ;; esac
done
export CLAUDE_CONFIG_DIR="$dir"
export DISABLE_FEEDBACK_COMMAND=1 CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1 DISABLE_ERROR_REPORTING=1
exec claude "$@"
