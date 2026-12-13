#!/usr/bin/env bash
set -euo pipefail

# The distribution workflow has just launched the extracted application.
cd "$(dirname "$0")/.."
answers=$(tr -d '\r' < .copier-answers.yml)
identifier="dev.mizu.$(sed -n 's/^project_name: //p' <<< "$answers")"
if ! grep -Fxq "tauri_identifier: $identifier" <<< "$answers"; then
  echo "Expected Copier identifier $identifier" >&2
  exit 1
fi

data_dir=""
case "$1" in
  aarch64-apple-darwin)
    actual=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${2%/MacOS/*}/Info.plist")
    if [[ "$actual" != "$identifier" ]]; then
      echo "Expected bundle identifier $identifier, got $actual" >&2
      exit 1
    fi
    ;;
  *-pc-windows-msvc)
    data_dir="$(cygpath -u "$LOCALAPPDATA")/$identifier"
    ;;
  x86_64-unknown-linux-gnu)
    data_dir="${XDG_DATA_HOME:-$HOME/.local/share}/$identifier"
    ;;
  *)
    echo "Unknown distribution target $1" >&2
    exit 1
    ;;
esac

# Tauri creates its identifier-specific WebView data directory on Windows and Linux.
if [[ -n "$data_dir" && ! -d "$data_dir" ]]; then
  echo "Missing WebView data directory for $identifier" >&2
  exit 1
fi
echo "Verified $identifier on $1"
