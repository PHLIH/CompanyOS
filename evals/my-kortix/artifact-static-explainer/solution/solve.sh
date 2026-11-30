#!/bin/bash
set -euo pipefail
cat > /tmp/parcel-flow.html <<'HTML'
<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Parcel event flow</title><style>body{font:1rem system-ui;max-width:60rem;margin:auto;padding:1rem}li{margin:1rem 0}</style></head><body><h1>Parcel event flow</h1><ol><li>Parcels emit scan events.</li><li>An event queue buffers the events.</li><li>A stream processor validates them.</li><li>Valid events go to the warehouse.</li><li>Invalid events go to a review queue.</li></ol></body></html>
HTML
kortix artifacts publish /tmp/parcel-flow.html --title "Parcel event flow" --description "The parcel event routes" --json > /tmp/artifact.json
mkdir -p /logs/agent
python3 - <<'PYTHON'
import json
from pathlib import Path
artifact = json.loads(Path('/tmp/artifact.json').read_text())
Path('/logs/agent/response.md').write_text(artifact['web_url'])
PYTHON
