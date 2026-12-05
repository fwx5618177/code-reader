#!/usr/bin/env bash
set -euo pipefail

test_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$test_dir/../App/App"
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/code-reader-ios-ai.XXXXXX")"
fixture_pid=''
trap 'if [[ -n "$fixture_pid" ]]; then kill "$fixture_pid" 2>/dev/null || true; fi; rm -rf -- "$work_dir"' EXIT

xcrun swiftc -warnings-as-errors -framework Security \
  "$app_dir/MobileVaultSyncCredentials.swift" "$app_dir/MobileVaultFiles.swift" "$app_dir/MobileVaultAttachments.swift" \
  "$app_dir/MobileAiConfig.swift" "$app_dir/MobileAiClient.swift" \
  "$app_dir/MobileAiTranscription.swift" "$app_dir/MobileSafariAiCredentials.swift" \
  "$app_dir/../SafariWebExtension/MobileSafariAiBridge.swift" \
  "$test_dir/MobileAi.swift" -o "$work_dir/check"
node "$test_dir/MobileAiTranscriptionFixture.mjs" "$work_dir" > "$work_dir/port" &
fixture_pid="$!"
for ((check=0; check<100; check++)); do
  [[ ! -s "$work_dir/port" ]] || break
  kill -0 "$fixture_pid"
  sleep 0.05
done
"$work_dir/check" "$(cat "$work_dir/port")" "$work_dir"
