#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$test_dir/../App"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/code-reader-ios-safari-clip.XXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT

xcrun swiftc -warnings-as-errors "$app_dir/App/MobileSharedInbox.swift" \
  "$app_dir/SafariWebExtension/MobileSafariClip.swift" "$test_dir/SafariClipInbox.swift" -o "$work_dir/check"
"$work_dir/check"
