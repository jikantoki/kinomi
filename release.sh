#!/usr/bin/env bash
# Kinomi リリース配置（ワンクリック用）
# 成果物を探して GitHub Release へ配置します。詳細は README の「リリース配置」を参照。
set -u
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js が見つかりません。https://nodejs.org/ からインストールしてください。" >&2
  exit 1
fi

if ! command -v gh >/dev/null 2>&1 && [ -z "${GITHUB_TOKEN:-}" ] && [ -z "${GH_TOKEN:-}" ]; then
  echo "gh CLI が見つかりません。" >&2
  echo "  macOS: brew install gh / Linux: https://github.com/cli/cli#installation" >&2
  echo "をインストールし、その後 gh auth login でログインしてから再実行してください。" >&2
  exit 1
fi

exec node tools/release.mjs "$@"
