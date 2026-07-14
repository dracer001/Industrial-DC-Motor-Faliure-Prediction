#!/bin/bash
# ── Motor Health Monitor — Backend startup script ─────────────────────────────
cd "$(dirname "$0")"

# Create .env from example if it doesn't exist
if [ ! -f .env ]; then
    cp .env.example .env
    echo "Created .env from .env.example — edit it before running in production"
fi

pip install -r requirements.txt -q
python app.py
