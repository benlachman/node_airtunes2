#!/bin/sh
# Local alternative to the "Prebuilt addon" workflow: builds the addon for the
# Raspberry Pi (linux-arm64, Debian trixie, Node 24) in Docker, then packs
# airtunes2-<version>.tgz. Needs Docker. Releases normally come from CI.
set -eu

cd "$(dirname "$0")/.."
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT

docker run --rm --platform linux/arm64 -v "$PWD:/source:ro" -v "$output:/output" \
  node:24-trixie sh -euc '
    cp -r /source/binding.gyp /source/src /tmp
    cd /tmp
    npx --yes node-gyp@latest rebuild
    cp build/Release/airtunes.node /output/
    node -p process.versions.modules > /output/abi'

scripts/pack-prebuilt.sh "$output/airtunes.node" "$(cat "$output/abi")"
