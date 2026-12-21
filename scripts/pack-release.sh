#!/bin/sh
# Local alternative to the "Prebuilt addon" workflow: builds the addon for the
# Raspberry Pi (linux-arm64, Debian trixie) on Node 20 and Node 24 in Docker,
# then packs airtunes2-<version>.tgz with both. Needs Docker. Releases normally
# come from CI.
set -eu

cd "$(dirname "$0")/.."
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT

pairs=""
for major in 20 24; do
  mkdir "$output/$major"
  docker run --rm --platform linux/arm64 -v "$PWD:/source:ro" -v "$output/$major:/output" \
    "node:$major-trixie" sh -euc '
      cp -r /source/binding.gyp /source/src /tmp
      cd /tmp
      npx --yes node-gyp@latest rebuild
      cp build/Release/airtunes.node /output/
      node -p process.versions.modules > /output/abi'
  pairs="$pairs $output/$major/airtunes.node:$(cat "$output/$major/abi")"
done

# shellcheck disable=SC2086
scripts/pack-prebuilt.sh $pairs
