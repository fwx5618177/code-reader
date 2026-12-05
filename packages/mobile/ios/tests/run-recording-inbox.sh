#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$test_dir/../App/App"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/code-reader-ios-recording.XXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT

xcrun swiftc -warnings-as-errors -framework AVFoundation \
  "$app_dir/MobileSharedInbox.swift" "$app_dir/MobileRecordingStore.swift" \
  "$test_dir/RecordingInbox.swift" -o "$work_dir/check"
"$work_dir/check"
