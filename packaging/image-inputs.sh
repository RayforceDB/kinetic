#!/bin/sh
# What makes the images' cached layers change when they should (packaging/node/Dockerfile), as GitHub Actions
# outputs: the year, for the Debian packages and toolchains, the month, for their updates in a small late layer,
# and Claude Code's latest version, for its layer. Latest, not stable: new models come with it.
set -eu
claude=$(curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 https://downloads.claude.ai/claude-code-releases/latest)
printf '%s' "$claude" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || { echo "Unexpected Claude Code version: $claude" >&2; exit 1; }
echo "claude=$claude"
echo "year=$(date -u +%Y)"
echo "month=$(date -u +%Y-%m)"
