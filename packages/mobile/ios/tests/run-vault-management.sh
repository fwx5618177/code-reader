#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/code-reader-ios-management.XXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT

xcrun swiftc -warnings-as-errors "$test_dir/../App/App/MobileVaultFiles.swift" "$test_dir/../App/App/MobileVaultTrash.swift" \
  "$test_dir/VaultManagement.swift" -o "$work_dir/check"
"$work_dir/check"

xcrun clang -Wall -Wextra -Werror -dynamiclib "$test_dir/SyncPublicationInterpose.c" -o "$work_dir/interpose.dylib"
CODE_READER_RACE=manage-relocate DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
CODE_READER_RACE=manage-revision DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
CODE_READER_RACE=manage-directory DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
CODE_READER_RACE=manage-directory-occupied DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
CODE_READER_RACE=manage-trash DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
CODE_READER_RACE=manage-trash-occupied DYLD_INSERT_LIBRARIES="$work_dir/interpose.dylib" "$work_dir/check"
