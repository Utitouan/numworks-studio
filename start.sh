#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8765}"
echo "Lancement de NumWorks Media Studio sur http://127.0.0.1:${PORT}"
exec python3 server.py
