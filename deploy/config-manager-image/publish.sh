#!/usr/bin/env bash
set -euo pipefail
# No rebuild, shared release pointer or Easy1 permissions here.
bash private.sh "$PROBE"
docker manifest inspect "$PROBE" >/dev/null
repo=${PROBE%@*}
tag="11.0.25-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Engine image IDs may identify either an OCI descriptor or a config.
docker image save "$TESTED" > "$work/image.tar"
config=$(tar -xOf "$work/image.tar" manifest.json | jq -er 'select(length == 1) | .[0].Config')
config_digest="sha256:$(tar -xOf "$work/image.tar" "$config" | sha256sum | cut -d' ' -f1)"
docker tag "$TESTED" "$repo:$tag"
docker push "$repo:$tag" | tee "$work/push"
digest=$(sed -nE 's/^.*digest: (sha256:[0-9a-f]{64}) size:.*$/\1/p' "$work/push")
ref="$repo@$digest"
bash private.sh "$ref"
docker manifest inspect "$ref" > "$work/manifest.json"
platform_digest=$digest
if jq -e 'has("manifests")' "$work/manifest.json" >/dev/null; then
  platform_digest=$(jq -er '[.manifests[] | select(.platform.os=="linux" and .platform.architecture=="amd64")]
    | select(length == 1) | .[0].digest' "$work/manifest.json")
  [[ "$platform_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
  docker manifest inspect "$repo@$platform_digest" > "$work/manifest.json"
fi
jq -e --arg config "$config_digest" '.config.digest == $config' "$work/manifest.json"
# Read the entire platform image into a fresh store, without Docker's cached layers.
skopeo copy --preserve-digests --src-authfile "${DOCKER_CONFIG:-$HOME/.docker}/config.json" \
  "docker://$repo@$platform_digest" "dir:$work/readback"
test "sha256:$(sha256sum "$work/readback/manifest.json" | cut -d' ' -f1)" = "$platform_digest"
jq -n --arg ref "$ref" --arg config "$config_digest" --arg commit "$SOURCE" \
  --arg recipe "$GITHUB_SHA" --arg lock "$(sha256sum package-lock.json | cut -d' ' -f1)" \
  --arg amd64 "$platform_digest" --arg tag "$tag" --arg run "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
  '{service:"config-manager", version:"11.0.25", platform:"linux/amd64", image:$ref,
    amd64Digest:$amd64, configDigest:$config, releaseCommit:$commit, recipeCommit:$recipe, lockSha256:$lock,
    retentionTag:$tag, run:$run, checks:{registryReadback:true, postgres:true, healthyProbes:3, peerVersion:"11.0.24", peers:6},
    workerPullVerified:false, rollbackVerified:false}' > receipt.json
