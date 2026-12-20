#!/usr/bin/env bash
# Exercise the handoff entirely offline. No Docker daemon or registry is used.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp private.sh publish.sh package-lock.json "$tmp/"
cd "$tmp"
export PROBE="code.bettercorp.dev/bettercorp/betterportal-config-manager@sha256:$(printf 'a%.0s' {1..64})"
export TESTED=fixture SOURCE=release GITHUB_SHA=recipe GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=2
export GITHUB_SERVER_URL=https://example.invalid GITHUB_REPOSITORY=fixture
printf 'fixture' > config.json
printf '[{"Config":"config.json"}]' > manifest.json
export GOOD="sha256:$(sha256sum config.json | cut -d' ' -f1)"
printf '{"config":{"digest":"%s"}}' "$GOOD" > platform.json
export PLATFORM="sha256:$(sha256sum platform.json | cut -d' ' -f1)"
export REMOTE="$PLATFORM"
cat > docker <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1" in
  --config)
    if [[ ${PUBLIC:-no} == yes ]]; then exit 0; fi
    echo unauthorized >&2
    exit 1 ;;
  image) tar -cf - config.json manifest.json ;;
  tag) test "$2" = "$TESTED" ;;
  push) echo "fixture: digest: $REMOTE size: 123" ;;
  manifest)
    if [[ ${INDEX:-no} == yes && "$3" == *"@$REMOTE" ]]; then
      printf '{"manifests":[{"digest":"%s","platform":{"os":"linux","architecture":"amd64"}}]}' "$PLATFORM"
      exit 0
    fi
    printf '{"config":{"digest":"%s"}}' "${CONFIG:-$GOOD}" ;;
  *) exit 1 ;;
esac
MOCK
cat > skopeo <<'MOCK'
#!/usr/bin/env bash
set -eu
test "$5" = "docker://${PROBE%@*}@$PLATFORM"
test "${FAIL_READBACK:-no}" != yes
mkdir "${6#dir:}"
cp platform.json "${6#dir:}/manifest.json"
MOCK
chmod +x docker skopeo
export PATH="$tmp:$PATH"
if bash private.sh "example.invalid/test:latest"; then exit 1; fi
if PUBLIC=yes bash publish.sh; then exit 1; fi
if CONFIG=wrong bash publish.sh; then exit 1; fi
if FAIL_READBACK=yes bash publish.sh; then exit 1; fi
test ! -e receipt.json
bash publish.sh
jq -e --arg ref "${PROBE%@*}@$REMOTE" --arg digest "$GOOD" \
  '.image == $ref and .configDigest == $digest and .workerPullVerified == false and .rollbackVerified == false' receipt.json
INDEX=yes REMOTE="sha256:$(printf 'b%.0s' {1..64})" bash publish.sh
jq -e --arg child "$PLATFORM" '.amd64Digest == $child' receipt.json
