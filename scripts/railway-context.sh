#!/usr/bin/env bash
# Prepare one reviewed commit for upload. No Railway access or local .env files.
set -euo pipefail
if [[ $# != 2 || ( $1 != bazaar-chat && $1 != dealify-pilot ) ]]; then
  echo 'Usage: bash scripts/railway-context.sh {bazaar-chat|dealify-pilot} NEW_DIRECTORY' >&2
  exit 2
fi
service=$1
directory=$2
commit=$(git rev-parse --verify HEAD)
mkdir -m 700 -- "$directory"
git archive "$commit" Dockerfile .dockerignore package.json pnpm-lock.yaml pnpm-workspace.yaml \
  'tsconfig*.json' packages apps/server apps/web | tar -x -C "$directory"
if [[ "$service" == bazaar-chat ]]; then
  # Start the single-store demo with the existing Shopify catalog and Supabase
  # policy. Do not resume third-party chat/voice processing on a test restart.
  cat >> "$directory/Dockerfile" <<'DOCKER'

FROM runtime AS storefront
CMD ["env", "-u", "BACKBOARD_API_KEY", "-u", "ELEVENLABS_API_KEY", "node", "apps/server/src/index.js"]
DOCKER
fi
echo "Prepared $service from $commit in $directory"
