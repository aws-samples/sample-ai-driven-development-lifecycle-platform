#!/bin/bash

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &> /dev/null && pwd)

set -e

cd "$SCRIPT_DIR"/../code

assets_dir="$SCRIPT_DIR"/../assets

# Make sure the assets directory exists
mkdir -p "$assets_dir"

# ── UI Frontend ──────────────────────────────────────────────
echo "Building UI Frontend..."
(cd ui-frontend && npm install && npm run build)

rm -f "$assets_dir"/ui-frontend.zip
(cd ui-frontend/dist && zip -qr "$assets_dir"/ui-frontend.zip .)

echo "UI Frontend packaged successfully"

# ── icode-agent ──────────────────────────────────────────────
rm -f "$assets_dir"/icode-agent.zip
(cd agentcore-runtime/icode-agent && zip -qr "$assets_dir"/icode-agent.zip . \
  -x "*/node_modules/*" -x "*/__pycache__/*" -x "*/.venv/*")

echo "icode-agent packaged successfully"

# ── Lambda Tools ─────────────────────────────────────────────
rm -f "$assets_dir"/lambda-tools.zip
(cd agentcore-gateway/lambda-tools && zip -qr "$assets_dir"/lambda-tools.zip .)

echo "lambda-tools packaged successfully"

# ── Lambda Tools Diagram ──────────────────────────────────────────────
rm -f "$assets_dir"/lambda-diagram-tools.zip
(cd agentcore-gateway/lambda-diagram-tools && zip -qr "$assets_dir"/lambda-diagram-tools.zip .)

echo "lambda-diagram-tools packaged successfully"
