#!/bin/sh
# Bundles the API into one ESM file for a Vercel serverless function (docs/ops/deploy-vercel.md).
# Output: apps/api/.vercel-deploy/ (gitignored), deployable with `vercel deploy apps/api/.vercel-deploy`.
set -eu
cd "$(dirname "$0")/.."
out=.vercel-deploy
rm -rf "$out/api"
mkdir -p "$out/api"
../../node_modules/.bin/esbuild src/vercel.ts \
  --bundle --platform=node --format=esm --target=node22 \
  --external:pg-native \
  --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
  --outfile="$out/api/index.mjs" --log-level=warning
cat > "$out/vercel.json" <<'JSON'
{
  "rewrites": [{ "source": "/(.*)", "destination": "/api" }],
  "functions": { "api/index.mjs": { "maxDuration": 30 } }
}
JSON
echo '{ "private": true, "type": "module" }' > "$out/package.json"
ls -la "$out/api"
