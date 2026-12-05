#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source_dir="$test_dir/../App/App"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/code-reader-ios-sync-races.XXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT

xcrun clang -Wall -Wextra -Werror -dynamiclib \
  "$test_dir/SyncPublicationInterpose.c" -o "$work_dir/interpose.dylib"
xcrun swiftc -warnings-as-errors \
  "$source_dir/MobileVaultFiles.swift" "$source_dir/MobileVaultSyncFiles.swift" "$source_dir/MobileVaultTrash.swift" \
  "$test_dir/SyncPublicationRace.swift" -o "$work_dir/check"

for scenario in publish-success publish publish-retarget trash-success trash trash-occupied exchange; do
  CODE_READER_RACE="$scenario" DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
done
