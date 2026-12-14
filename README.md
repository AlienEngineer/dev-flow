# Dev Flow

Copilot CLI Dev Flow extension and agent, installable globally for your user so they are available in every repository.

## Install

Paste this into a terminal from any directory:

```sh
set -eu
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

git clone --depth 1 https://github.com/AlienEngineer/dev-flow.git "$tmp_dir/dev-flow"
copilot_home="${COPILOT_HOME:-$HOME/.copilot}"
mkdir -p "$copilot_home/extensions" "$copilot_home/agents"
cp -R "$tmp_dir/dev-flow/.github/extensions/dev-flow" "$copilot_home/extensions/"
cp "$tmp_dir/dev-flow/.github/agents/dev-flow.agent.md" "$copilot_home/agents/"
printf 'Dev Flow installed in %s. Restart Copilot CLI to load it.\n' "$copilot_home"
```

The extension provides the Dev Flow tools and dashboard. The `dev-flow` agent routes implementation requests to those tools. After restarting Copilot CLI, select the agent with `/agent dev-flow`.
