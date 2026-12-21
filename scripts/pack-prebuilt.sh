#!/bin/sh
# Packs airtunes2-<version>.tgz with already-built addons bundled as the
# prebuilts for linux-arm64, one per Node ABI.
# Usage: scripts/pack-prebuilt.sh <path to airtunes.node>:<node ABI> ...
# The ABI is process.versions.modules: 115 for Node 20, 137 for Node 24.
# A pair without ":<ABI>" uses the ABI of the Node running this script.
set -eu

cd "$(dirname "$0")/.."
addons=""
for pair in "$@"; do
  addon=$(realpath "${pair%%:*}")
  abi=${pair#*:}
  [ "$abi" = "$pair" ] && abi=$(node -p process.versions.modules)
  addons="$addons $addon:$abi"
done

rm -rf prebuilds
for pair in $addons; do
  prebuilt=prebuilds/linux-arm64-node-${pair#*:}
  mkdir -p "$prebuilt"
  cp "${pair%%:*}" "$prebuilt/airtunes.node"
  strip --strip-unneeded "$prebuilt/airtunes.node"
done
npm pack
