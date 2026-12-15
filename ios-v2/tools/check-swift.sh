#!/usr/bin/env bash
# Compile and run the UI-free Swift checks, then run the JS analyzer on the
# same synthetic log: the two summaries must match.
# Uses swiftc if installed (macOS with Xcode), else the swift:6.2 Docker image.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
files=(ProfessorAlan/Metrics/Detect.swift ProfessorAlan/Metrics/CallLog.swift ProfessorAlan/Metrics/MouthMotion.swift ProfessorAlan/Metrics/Framing.swift ProfessorAlan/Metrics/Probe.swift ProfessorAlan/Call/Backend.swift tools/swift-check/main.swift)
if command -v swiftc >/dev/null; then
  (cd "$here" && swiftc -O -o "$out/check" "${files[@]}" && "$out/check" "$out/synthetic.json")
else
  docker run --rm -v "$here":/src:ro -v "$out":/out swift:6.2-noble \
    bash -c "cd /src && swiftc -O -o /out/check ${files[*]} && /out/check /out/synthetic.json"
fi
node "$here/tools/analyze.mjs" "$out/synthetic.json" 2>/dev/null | head -3
