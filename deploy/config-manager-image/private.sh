#!/usr/bin/env bash
# Require explicit operator configuration and a known manifest that denies anonymous reads.
set -euo pipefail
ref=${1:?missing CONFIG_MANAGER_PRIVATE_PROBE}
if [[ ! "$ref" =~ ^code\.bettercorp\.dev/bettercorp/betterportal-config-manager@sha256:[a-f0-9]{64}$ ]]; then
  echo "Expected the approved Config Manager repository and an immutable probe digest" >&2
  exit 1
fi
empty=$(mktemp -d)
trap 'rm -rf "$empty"' EXIT
if docker --config "$empty" manifest inspect "$ref" > /dev/null 2>"$empty/error"; then
  echo "Anonymous manifest read succeeded, refusing this destination" >&2
  exit 1
fi
grep -Eiq 'unauthorized|denied|authentication required|manifest unknown' "$empty/error"
