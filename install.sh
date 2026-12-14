#!/usr/bin/env bash
# install.sh: build, install and reload the extension without logging out.
#
# Usage: ./install.sh            # from the repository folder
#
# extension.js is a loader that imports builds/<current>/indicator.js on each enable(), so each
# install puts the indicator in a new builds/<stamp>/ folder and then disables and enables the
# extension: the Shell imports the new path and runs the new code. Only a change to extension.js
# itself (the loader) still needs a new login. (Same pattern as gatus-indicator.)
set -euo pipefail
cd "$(dirname "$0")"
uuid=$(python3 -c 'import json; print(json.load(open("metadata.json"))["uuid"])')
stamp=$(date +%Y%m%d%H%M%S)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

cp metadata.json extension.js "$stage"/
mkdir -p "$stage/builds/$stamp"
cp indicator.js "$stage/builds/$stamp"/
echo "$stamp" > "$stage/builds/current"

gnome-extensions pack --force --out-dir="$stage" --extra-source=builds "$stage"
gnome-extensions install --force "$stage/$uuid.shell-extension.zip"

# The Shell picks the new build up on the next enable(). A first install, or one over a version
# without the loader, isn't known to the running Shell yet: that one needs a log out and back in.
if gnome-extensions info "$uuid" 2>/dev/null | grep -q 'State: ACTIVE'; then
    gnome-extensions disable "$uuid"
    gnome-extensions enable "$uuid"
    sleep 1
    gnome-extensions info "$uuid" | grep -E 'State' || true
    echo "installed build $stamp and reloaded it"
else
    echo "installed build $stamp; log out and back in, then: gnome-extensions enable $uuid"
fi
