#!/bin/bash
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found. Please install Node.js 22.13+ from https://nodejs.org/"
  read -r -p "Press Enter to exit..."
  exit 1
fi

echo "Starting BOSS Job Hunter local web workspace..."
node "./bin/boss-app.mjs" "$@"
