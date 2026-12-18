#!/usr/bin/env bash
# bloom.io launcher for macOS / Linux
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found. Please install it once from https://nodejs.org (the LTS button), then run ./start.sh again."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "First run: installing game files (about a minute)..."
  npm install || exit 1
fi

echo "Starting bloom.io..."
(sleep 2; (command -v xdg-open >/dev/null 2>&1 && xdg-open http://localhost:3000) || (command -v open >/dev/null 2>&1 && open http://localhost:3000)) >/dev/null 2>&1 &
npm start
