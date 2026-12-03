#!/usr/bin/env bash
# Production edge worker (Cloudflare `testa-edge`, https://edge.testa-soft.tech).
#
#   deploy/production/edge.sh deploy                    deploy the worker
#   deploy/production/edge.sh pixel                     build + upload the 4.0 pixel bundle
#   deploy/production/edge.sh config <project-uuid>     copy a project's config from the collector
#
# The worker serves GET /projects/<uuid>.js from two KV entries that nothing
# fills in automatically yet: `integration_bundle:4.0` and `project_config:<uuid>`.
# Re-run `config` after changing that project's experiments in crobot.
#
# KV namespace ids are not committed: they live in ~/.config/testa-production/edge.env
#   KV_PROJECT_CONFIG_ID=...
#   KV_INTEGRATION_BUNDLES_ID=...
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
EDGE="$ROOT/apps/edge"
ENV_FILE="${TESTA_PRODUCTION_EDGE_ENV:-$HOME/.config/testa-production/edge.env}"
# Read straight from the collector: config.testa-soft.tech splices the CALLER's geo in.
COLLECTOR_URL="${COLLECTOR_URL:-https://testa-collector.fly.dev}"
CONFIG="$EDGE/.wrangler.production.toml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP" "$CONFIG"' EXIT

# shellcheck disable=SC1090
. "$ENV_FILE"
: "${KV_PROJECT_CONFIG_ID:?missing in $ENV_FILE}" "${KV_INTEGRATION_BUNDLES_ID:?missing in $ENV_FILE}"

sed -e "s/PLACEHOLDER_PRODUCTION_PROJECT_CONFIG/$KV_PROJECT_CONFIG_ID/" \
    -e "s/PLACEHOLDER_PRODUCTION_BUNDLES/$KV_INTEGRATION_BUNDLES_ID/" \
    "$EDGE/wrangler.toml" > "$CONFIG"

wrangler() { (cd "$EDGE" && npx wrangler "$@" --config "$CONFIG" --env production); }

case "${1:-}" in
  deploy)
    wrangler deploy
    ;;
  pixel)
    pnpm --dir "$ROOT" --filter @testa-platform/pixel build
    # The loader must run first: it installs window._testa before the runtime hydrates it.
    # Source-map comments point at files the worker does not serve.
    for f in loader runtime; do
      grep -v '^//# sourceMappingURL=' "$ROOT/apps/pixel/dist/$f.min.js"
      printf '\n'
    done > "$TMP/bundle.js"
    wrangler kv key put "integration_bundle:4.0" --path "$TMP/bundle.js" --binding KV_INTEGRATION_BUNDLES
    ;;
  config)
    SLUG="${2:?usage: edge.sh config <project-uuid>}"
    curl -fsS "$COLLECTOR_URL/api/v1/config/$SLUG" -o "$TMP/config.json"
    wrangler kv key put "project_config:$SLUG" --path "$TMP/config.json" --binding KV_PROJECT_CONFIG
    echo "published: https://edge.testa-soft.tech/projects/$SLUG.js"
    ;;
  *)
    echo "usage: edge.sh deploy | pixel | config <project-uuid>" >&2
    exit 2
    ;;
esac
