#!/usr/bin/env bash
set -euo pipefail
repo=repos/BetterCorp/BetterPortal
[[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
tag=$(git rev-parse --verify "refs/tags/v$VERSION")
source=$(git rev-parse "$tag^{commit}")
git merge-base --is-ancestor "$source" origin/master
gh api "$repo/git/tags/$tag" |
  jq -e --arg sha "$source" --arg name "v$VERSION" \
    '.tag == $name and .verification.verified and .object.type == "commit" and .object.sha == $sha'
git show "$source:package.json" | jq -e --arg v "$VERSION" '.version == $v'
if [[ "$GITHUB_EVENT_NAME" == workflow_run ]]; then
  test "$source" = "$TRIGGER_SHA"
  test "$TRIGGER_TAG" = "v$VERSION"
fi
for workflow in ci.yml:master publish.yml:v"$VERSION"; do
  gh api "$repo/actions/workflows/${workflow%:*}/runs?head_sha=$source&event=push&per_page=100" |
    jq -e --arg sha "$source" --arg branch "${workflow#*:}" \
      'any(.workflow_runs[]; .head_sha == $sha and .head_branch == $branch and .conclusion == "success")'
done
echo "source=$source" >> "$GITHUB_OUTPUT"
echo "version=$VERSION" >> "$GITHUB_OUTPUT"
