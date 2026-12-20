#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bundle_path="${repo_root}/dist/ha-amap.js"
component_dir="${repo_root}/custom_components/ha_amap"
out_zip="${repo_root}/dist/ha_amap.zip"

if [ ! -f "$bundle_path" ]; then
  echo "Missing built frontend bundle: ${bundle_path}" >&2
  exit 1
fi

if [ ! -f "${component_dir}/manifest.json" ]; then
  echo "Missing integration manifest: ${component_dir}/manifest.json" >&2
  exit 1
fi

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

cp -R "${component_dir}/." "$stage/"
find "$stage" -name "__pycache__" -type d -exec rm -rf {} +
find "$stage" -name "*.pyc" -type f -delete
find "$stage" -name ".DS_Store" -type f -delete
rm -rf "${stage}/frontend"
mkdir -p "${stage}/frontend"
cp "$bundle_path" "${stage}/frontend/ha-amap.js"

rm -f "$out_zip"
(cd "$stage" && zip -q -r "$out_zip" .)

entries="$(unzip -Z1 "$out_zip")"
for required in "manifest.json" "__init__.py" "frontend/ha-amap.js"; do
  if ! printf '%s\n' "$entries" | grep -qxF "$required"; then
    echo "Archive missing required root entry: ${required}" >&2
    exit 1
  fi
done

if printf '%s\n' "$entries" | grep -qE '^(ha_amap|custom_components)/'; then
  echo "Archive must not include a top-level ha_amap/ or custom_components/ wrapper directory" >&2
  exit 1
fi

echo "Packaged integration archive: ${out_zip}"
