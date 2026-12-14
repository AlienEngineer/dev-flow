#!/bin/sh
set -eu

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

curl -fsSL https://github.com/AlienEngineer/dev-flow/archive/refs/heads/main.tar.gz \
  | tar -xz -C "$tmp_dir"

repo_dir="$tmp_dir/dev-flow-main"
copilot_home="${COPILOT_HOME:-$HOME/.copilot}"
mkdir -p "$copilot_home/extensions" "$copilot_home/agents"
cp -R "$repo_dir/.github/extensions/dev-flow" "$copilot_home/extensions/"
cp "$repo_dir/.github/agents/dev-flow.agent.md" "$copilot_home/agents/"

printf 'Dev Flow installed in %s. Restart Copilot CLI to load it.\n' "$copilot_home"
