#!/bin/sh
# Packs airtunes2-<version>.tgz with an already-built addon bundled as the
# prebuilt for linux-arm64 and the given Node ABI.
# Usage: scripts/pack-prebuilt.sh <path to airtunes.node> [node ABI]
# The ABI (process.versions.modules, 137 for Node 24) defaults to this Node's.
set -eu

cd "$(dirname "$0")/.."
addon=$(realpath "$1")
abi=${2:-$(node -p process.versions.modules)}
prebuilt=prebuilds/linux-arm64-node-$abi

rm -rf prebuilds
mkdir -p "$prebuilt"
cp "$addon" "$prebuilt/airtunes.node"
strip --strip-unneeded "$prebuilt/airtunes.node"
npm pack
