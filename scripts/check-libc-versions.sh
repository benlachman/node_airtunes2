#!/bin/sh
# Fails if an addon needs a newer glibc or libstdc++ than the oldest target,
# Debian 13 trixie: glibc 2.41, libstdc++ from GCC 14 (GLIBCXX 3.4.33, CXXABI 1.3.15).
# Usage: scripts/check-libc-versions.sh <airtunes.node>...
set -eu

newest() { # prefix -> highest version the addon references
  objdump -T "$2" | grep -o "$1[0-9._]*" | sed "s/^$1//" | sort -uV | tail -1
}

status=0
for addon in "$@"; do
  for limit in GLIBC_:2.41 GLIBCXX_:3.4.33 CXXABI_:1.3.15; do
    prefix=${limit%%:*}
    maximum=${limit#*:}
    found=$(newest "$prefix" "$addon")
    echo "$addon needs ${prefix}${found:-none} (limit ${prefix}$maximum)"
    if [ -n "$found" ] && [ "$(printf '%s\n%s\n' "$found" "$maximum" | sort -V | tail -1)" != "$maximum" ]; then
      echo "error: $addon needs ${prefix}$found, newer than Debian trixie provides" >&2
      status=1
    fi
  done
done
exit $status
