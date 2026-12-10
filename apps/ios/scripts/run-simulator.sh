#!/bin/sh
# Installs and launches a built app on an iOS simulator (`make run`, UL-498):
#
#   sh apps/ios/scripts/run-simulator.sh <App.app> [simulator name or UDID]
#
# Without a simulator it takes the booted one, else the newest available iPhone, and boots it. The
# bundle id is read from the app, so the dev, staging and prod builds each launch as themselves.
set -eu

app=$1
wanted=${2:-}

if [ ! -d "$app" ]; then
  echo "run-simulator: no app at $app (run make build first)" >&2
  exit 1
fi

# `simctl list` lines look like "    iPhone 17 (UDID) (Booted)".
devices=$(xcrun simctl list devices available)
udid_of() {
  printf '%s\n' "$devices" | sed -n "s/^ *$1 (\([0-9A-F-]\{36\}\)) (.*/\1/p" | tail -n 1
}

if [ -n "$wanted" ]; then
  case "$wanted" in
    *-*-*-*-*) device=$wanted ;;
    *) device=$(udid_of "$wanted") ;;
  esac
else
  device=$(printf '%s\n' "$devices" | sed -n 's/^ *.* (\([0-9A-F-]\{36\}\)) (Booted).*/\1/p' | head -n 1)
  [ -n "$device" ] || device=$(udid_of 'iPhone[^(]*')
fi
if [ -z "$device" ]; then
  echo "run-simulator: no simulator found${wanted:+ named $wanted}; add one in Xcode (Window > Devices and Simulators)" >&2
  exit 1
fi

bundle_id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")
# Booting a booted device fails with "current state: Booted": that is fine.
xcrun simctl boot "$device" 2>/dev/null || true
# Show the device; without a Simulator window the app still runs.
open -b com.apple.iphonesimulator --args -CurrentDeviceUDID "$device" || true
xcrun simctl install "$device" "$app"
xcrun simctl launch "$device" "$bundle_id"
