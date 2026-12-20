#!/usr/bin/env bash
# Exercise the handoff entirely offline. No Docker daemon or registry is used.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp publish.sh catalog.mjs "$tmp/"
cp seed-lock.json "$tmp/resolved-lock.json"
cd "$tmp"
export EXPECTED=code.bettercorp.dev/bettercorp/betterportal-auth-default
export SERVICE=auth-default VERSION=11.0.25 TESTED=fixture SOURCE=release GITHUB_SHA=recipe GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=2
export GITHUB_SERVER_URL=https://example.invalid GITHUB_REPOSITORY=fixture
printf 'fixture' > config.json
printf '[{"Config":"config.json"}]' > manifest.json
export GOOD="sha256:$(sha256sum config.json | cut -d' ' -f1)"
printf '{"config":{"digest":"%s"}}' "$GOOD" > platform.json
export PLATFORM="sha256:$(sha256sum platform.json | cut -d' ' -f1)"
printf '{"manifests":[{"digest":"%s","platform":{"os":"linux","architecture":"amd64"}}]}' "$PLATFORM" > index.json
export REMOTE="$PLATFORM"
cat > docker <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1" in
  image) tar -cf - config.json manifest.json ;;
  tag) test "$2" = "$TESTED" && test "$3" = "$EXPECTED:11.0.25" ;;
  push)
    test "$2" = "$EXPECTED:11.0.25"
    echo "fixture: digest: $REMOTE size: 123" ;;
  *) exit 1 ;;
esac
MOCK
cat > skopeo <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1" in
  inspect)
    if [[ "$2" == --raw ]]; then
      test "$3" = "docker://$EXPECTED:$VERSION"
      case "${EXISTING:-absent}" in
        yes) exit 0 ;;
        unavailable) echo timeout >&2 ;;
        absent) echo 'manifest unknown' >&2 ;;
      esac
      exit 1
    fi
    test "$*" = "inspect --no-creds --raw docker://$EXPECTED@$REMOTE"
    cat "${MANIFEST:-platform}.json" ;;
  copy)
    test "$2 $3 $4" = "--preserve-digests --src-no-creds docker://$EXPECTED@$PLATFORM"
    test "${FAIL_READBACK:-no}" != yes
    mkdir "${5#dir:}"
    cp platform.json "${5#dir:}/manifest.json" ;;
  *) exit 1 ;;
esac
MOCK
cat > curl <<'MOCK'
#!/usr/bin/env bash
set -eu
test "${!#}" = https://code.bettercorp.dev/api/v1/packages/bettercorp/container/betterportal-auth-default/11.0.25
printf '{"name":"betterportal-auth-default","type":"container","version":"11.0.25","repository":{"full_name":"%s","html_url":"https://code.bettercorp.dev/BetterCorp/BetterPortal"}}' "${LINK:-BetterCorp/BetterPortal}"
MOCK
chmod +x docker skopeo curl
export PATH="$tmp:$PATH"
if SERVICE=config-manager bash publish.sh; then exit 1; fi
if EXISTING=yes bash publish.sh; then exit 1; fi
if EXISTING=unavailable bash publish.sh; then exit 1; fi
if FAIL_READBACK=yes bash publish.sh; then exit 1; fi
if MANIFEST=index bash publish.sh; then exit 1; fi
printf 'different' > config.json
if bash publish.sh; then exit 1; fi
printf 'fixture' > config.json
test ! -e receipt.json
if LINK=BetterCorp/other bash publish.sh >link.log 2>&1; then exit 1; fi
grep -q 'Link Repository' link.log
jq -e '.repositoryLinked == false' receipt.json
bash publish.sh
jq -e --arg ref "$EXPECTED@$REMOTE" --arg digest "$GOOD" \
  '.image == $ref and .configDigest == $digest and .workerPullVerified == false and .rollbackVerified == false
   and .repositoryLinked and .checks.anonymousReadback' receipt.json
MANIFEST=index REMOTE="sha256:$(sha256sum index.json | cut -d' ' -f1)" bash publish.sh
jq -e --arg child "$PLATFORM" '.amd64Digest == $child and .repositoryLinked' receipt.json
