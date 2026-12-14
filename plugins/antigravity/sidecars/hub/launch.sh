#!/bin/sh
# Select a Node.js >= 22.5 binary (required for built-in node:sqlite) regardless of
# host PATH ordering (e.g. Linux hosts where /usr/bin/node is v18 and Node 22 lives in /usr/local/bin).
set -eu

pick_node() {
  for candidate in \
    "${PERSONAL_HUB_NODE:-}" \
    "$(command -v agy-node 2>/dev/null || true)" \
    /usr/local/bin/agy-node \
    /usr/local/bin/node \
    /usr/local/node22/bin/node \
    /opt/homebrew/bin/node \
    "$(command -v node 2>/dev/null || true)"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    if "$candidate" -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(maj>22||(maj===22&&min>=5)?0:1)' 2>/dev/null; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(pick_node || command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Personal Hub requires Node.js >= 22.5.0 with built-in node:sqlite (no node binary found)." >&2
  exit 1
fi

exec "$NODE_BIN" main.mjs "$@"
