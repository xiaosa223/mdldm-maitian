#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  encode)
    [[ "$#" = 2 ]] || { echo 'usage: phone.sh encode TEXT' >&2; exit 2; }
    printf '%s' "$2" | base64 | tr -d '\r\n'
    ;;
  preflight)
    root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)"
    exec node "$root/src/android/preflight.mjs"
    ;;
  *)
    echo 'usage: phone.sh {encode TEXT|preflight}; see hub android-step for reviewed UI actions' >&2
    exit 2
    ;;
esac
