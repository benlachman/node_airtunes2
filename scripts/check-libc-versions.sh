#!/bin/sh
# Fails if an addon needs a newer glibc or libstdc++ than the oldest target,
# Debian 13 trixie: glibc 2.41, libstdc++ from GCC 14 (GLIBCXX 3.4.33, CXXABI 1.3.15).
# Also fails when it cannot read the addon's symbols, so a broken check never passes.
# Usage: scripts/check-libc-versions.sh <airtunes.node>...
# OBJDUMP overrides the objdump command (the tests use it).
set -eu

objdump=${OBJDUMP:-objdump}
if ! command -v "$objdump" >/dev/null 2>&1; then
  echo "error: $objdump is not installed or not on PATH" >&2
  exit 1
fi

newest() { # prefix symbols -> highest version referenced, empty if none
  printf '%s\n' "$2" | grep -o "$1[0-9._]*" | sed "s/^$1//" | sort -uV | tail -1 || true
}

status=0
for addon in "$@"; do
  if ! symbols=$("$objdump" -T "$addon" 2>&1); then
    echo "error: $objdump -T $addon failed: $symbols" >&2
    status=1
    continue
  fi
  if [ -z "$(newest GLIBC_ "$symbols")" ]; then
    echo "error: no GLIBC_ symbols found in $addon, so the check cannot be trusted" >&2
    status=1
    continue
  fi
  for limit in GLIBC_:2.41 GLIBCXX_:3.4.33 CXXABI_:1.3.15; do
    prefix=${limit%%:*}
    maximum=${limit#*:}
    found=$(newest "$prefix" "$symbols")
    echo "$addon needs ${prefix}${found:-none} (limit ${prefix}$maximum)"
    if [ -n "$found" ] && [ "$(printf '%s\n%s\n' "$found" "$maximum" | sort -V | tail -1)" != "$maximum" ]; then
      echo "error: $addon needs ${prefix}$found, newer than Debian trixie provides" >&2
      status=1
    fi
  done
done
exit $status
