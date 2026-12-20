#!/usr/bin/env bash
set -euo pipefail
# No rebuild, shared release pointer or Easy1 permissions here.
repo=$(node --input-type=module -e '
  import { image, targets } from "./catalog.mjs";
  const { SERVICE, VERSION } = process.env;
  if (!targets(VERSION).includes(SERVICE)) process.exit(1);
  console.log(image(SERVICE).repository);
')
mirror=https://code.bettercorp.dev/BetterCorp/BetterPortal
tag=$VERSION
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Engine image IDs may identify either an OCI descriptor or a config.
docker image save "$TESTED" > "$work/image.tar"
config=$(tar -xOf "$work/image.tar" manifest.json | jq -er 'select(length == 1) | .[0].Config')
config_digest="sha256:$(tar -xOf "$work/image.tar" "$config" | sha256sum | cut -d' ' -f1)"
# Serialize per service and version in Actions. Fail closed even on unknown registry errors.
if skopeo inspect --raw "docker://$repo:$tag" > /dev/null 2>"$work/status"; then
  echo "Version already exists. Verify its retained receipt instead of replacing it." >&2
  exit 1
fi
grep -Eiq 'manifest unknown|name unknown' "$work/status"
docker tag "$TESTED" "$repo:$tag"
docker push "$repo:$tag" | tee "$work/push"
digest=$(sed -nE 's/^.*digest: (sha256:[0-9a-f]{64}) size:.*$/\1/p' "$work/push")
ref="$repo@$digest"
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
# Read by immutable digest without the publisher's login, including the index if present.
skopeo inspect --no-creds --raw "docker://$ref" > "$work/manifest.json"
test "sha256:$(sha256sum "$work/manifest.json" | cut -d' ' -f1)" = "$digest"
platform_digest=$digest
if jq -e 'has("manifests")' "$work/manifest.json" >/dev/null; then
  platform_digest=$(jq -er '[.manifests[] | select(.platform.os=="linux" and .platform.architecture=="amd64")]
    | select(length == 1) | .[0].digest' "$work/manifest.json")
  [[ "$platform_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
fi
# Read the entire platform image into a fresh store, without Docker's cached layers.
skopeo copy --preserve-digests --src-no-creds \
  "docker://$repo@$platform_digest" "dir:$work/readback"
test "sha256:$(sha256sum "$work/readback/manifest.json" | cut -d' ' -f1)" = "$platform_digest"
jq -e --arg config "$config_digest" '.config.digest == $config' "$work/readback/manifest.json"

# Forgejo attempts auto-linking only when it creates a package. A new tag cannot fix a missed link.
linked=false
if curl --fail --silent --show-error --retry 3 --max-time 20 \
  "https://code.bettercorp.dev/api/v1/packages/bettercorp/container/${repo##*/}/$tag" |
  jq -e --arg tag "$tag" --arg mirror "$mirror" --arg name "${repo##*/}" '
    .type == "container" and .name == $name and .version == $tag and
    .repository.full_name == "BetterCorp/BetterPortal" and .repository.html_url == $mirror'; then
  linked=true
fi
jq -n --arg service "$SERVICE" --argjson linked "$linked" --arg mirror "$mirror" --arg ref "$ref" --arg config "$config_digest" --arg commit "$SOURCE" \
  --arg recipe "$GITHUB_SHA" --arg lock "$(sha256sum resolved-lock.json | cut -d' ' -f1)" \
  --arg amd64 "$platform_digest" --arg tag "$tag" --arg run "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
  '{service:$service, version:$tag, platform:"linux/amd64", image:$ref,
    amd64Digest:$amd64, configDigest:$config, releaseCommit:$commit, recipeCommit:$recipe, lockSha256:$lock,
    mirror:$mirror, repositoryLinked:$linked, retentionTag:$tag, run:$run, checks:{anonymousReadback:true, postgres:($service=="config-manager"), healthyProbes:3},
    workerPullVerified:false, rollbackVerified:false}' > receipt.json
if [[ "$linked" != true ]]; then
  echo "::error::Image published and verified. Check package Settings → Link Repository → BetterCorp/BetterPortal, then verify the existing tag before handoff. Do not republish."
  exit 1
fi
