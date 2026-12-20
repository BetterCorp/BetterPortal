#!/usr/bin/env bash
set -euo pipefail
repo=repos/BetterCorp/BetterPortal
tag=c5309c1607aa9100365895cffb12def2d3899ff5
test "$(git rev-parse refs/tags/v11.0.25)" = "$tag"
test "$(git rev-parse "$tag^{commit}")" = "$SOURCE"
git merge-base --is-ancestor "$SOURCE" origin/master
gh api "$repo/git/tags/$tag" |
  jq -e --arg sha "$SOURCE" '.tag == "v11.0.25" and .verification.verified and .object.type == "commit" and .object.sha == $sha'
git show "$SOURCE:package.json" | jq -e '.version == "11.0.25"'
git show "$SOURCE:deploy/easy1/services.json" |
  jq -e '[.[] | select(.name == "config-manager")] | length == 1 and .[0].package == "@betterportal/config-manager" and .[0].replicas == 4'
for workflow in ci.yml:master publish.yml:v11.0.25; do
  gh api "$repo/actions/workflows/${workflow%:*}/runs?head_sha=$SOURCE&event=push&per_page=100" |
    jq -e --arg sha "$SOURCE" --arg branch "${workflow#*:}" \
      'any(.workflow_runs[]; .head_sha == $sha and .head_branch == $branch and .conclusion == "success")'
done
jq -e 'all(.packages | to_entries[] | select(.key != "");
  (.value.resolved | startswith("https://registry.npmjs.org/")) and (.value.integrity | startswith("sha512-")))' package-lock.json
