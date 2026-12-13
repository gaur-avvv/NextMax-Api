#!/usr/bin/env bash
# NextMax API — Linux / macOS setup
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js not found. Install Node 20+ from https://nodejs.org and re-run."
  exit 1
fi
node scripts/setup.mjs
