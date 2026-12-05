#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "$0")" && pwd)"
work_dir="$(mktemp -d "/tmp/code-reader-ios-sync-credentials.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT

xcrun swiftc -warnings-as-errors -framework Security \
  "$test_dir/../App/App/MobileVaultSyncCredentials.swift" "$test_dir/SyncCredentials.swift" \
  -o "$work_dir/check"
"$work_dir/check"
