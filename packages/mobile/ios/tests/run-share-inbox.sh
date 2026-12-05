#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$test_dir/../App/App"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/code-reader-ios-share.XXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT

xcrun swiftc -warnings-as-errors "$app_dir/MobileSharedInbox.swift" "$app_dir/MobileVaultFiles.swift" \
  "$app_dir/../ShareExtension/SharedItemProvider.swift" \
  "$test_dir/ShareInbox.swift" -o "$work_dir/check"
"$work_dir/check"
