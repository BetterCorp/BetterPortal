#!/usr/bin/env bash
# Read-only verification. Re-running this job never logs into or writes to Forgejo.
set -euo pipefail
repo=$(node --input-type=module -e 'import {image} from "./catalog.mjs"; console.log(image(process.env.SERVICE).repository)')
mirror=https://code.bettercorp.dev/BetterCorp/BetterPortal
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
skopeo inspect --no-creds --raw "docker://$repo:$VERSION" > "$work/manifest"
digest="sha256:$(sha256sum "$work/manifest" | cut -d' ' -f1)"
jq -e --arg service "$SERVICE" --arg version "$VERSION" --arg ref "$repo@$digest" \
  --arg sha "$SOURCE" --arg recipe "$GITHUB_SHA" --arg mirror "$mirror" \
  --arg run "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
  --arg lock "$(sha256sum resolved-lock.json | cut -d' ' -f1)" '
    .run == $run and .service == $service and .version == $version and .retentionTag == $version and
    .releaseCommit == $sha and .recipeCommit == $recipe and .lockSha256 == $lock and
    .image == $ref and .mirror == $mirror and .platform == "linux/amd64" and
    .checks.anonymousReadback == true and .checks.healthyProbes == 3 and
    (.service != "config-manager" or .checks.postgres == true)' receipt.json

platform=$(jq -er '.amd64Digest' receipt.json)
[[ "$platform" =~ ^sha256:[a-f0-9]{64}$ ]]
if jq -e 'has("manifests")' "$work/manifest" >/dev/null; then
  jq -e --arg platform "$platform" \
    '[.manifests[] | select(.platform.os=="linux" and .platform.architecture=="amd64") | .digest] == [$platform]' "$work/manifest"
  skopeo inspect --no-creds --raw "docker://$repo@$platform" > "$work/manifest"
fi
test "sha256:$(sha256sum "$work/manifest" | cut -d' ' -f1)" = "$platform"
test "$(jq -er '.config.digest' "$work/manifest")" = "$(jq -er '.configDigest' receipt.json)"

if ! curl --fail --silent --show-error --retry 3 --max-time 20 \
  "https://code.bettercorp.dev/api/v1/packages/bettercorp/container/${repo##*/}/$VERSION" |
  jq -e --arg tag "$VERSION" --arg mirror "$mirror" --arg name "${repo##*/}" '
    .type == "container" and .name == $name and .version == $tag and
    .repository.full_name == "BetterCorp/BetterPortal" and .repository.html_url == $mirror'; then
  echo "::error::Check package Settings → Link Repository → BetterCorp/BetterPortal, then re-run failed jobs in this run. Do not republish."
  exit 1
fi
jq '.repositoryLinked = true' receipt.json > verified-receipt.json
