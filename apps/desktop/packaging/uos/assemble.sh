#!/usr/bin/env bash
# Assemble a verified linux-unpacked tree without running maintainer scripts as root.
set -euo pipefail
export LC_ALL=C
umask 022
base=$(cd "$(dirname "$0")" && pwd)
icon="$base/../../resources/icon-windows.png"

fail() {
    echo "UOS amd64: $*" >&2
    exit 1
}

for tool in dpkg dpkg-deb sha256sum od install mktemp du awk tr find; do
    command -v "$tool" >/dev/null || fail "missing build tool $tool"
done
[[ $(dpkg --print-architecture) == amd64 ]] || fail 'requires an amd64 build host'
help=$(dpkg-deb --help)
[[ $help == *--root-owner-group* ]] || fail 'requires dpkg-deb with --root-owner-group'
for asset in "$icon" "$base/check-uos.sh" "$base/INSTALL.zh-CN.txt" "$base/njcb-harness.desktop"; do
    [[ -s $asset ]] || fail "missing $asset"
done
if [[ $1 == check ]]; then
    [[ -r $2/node_api.h ]] || fail "Node development headers missing in $2"
    command -v cc >/dev/null || fail 'missing C compiler (cc)'
    cc -std=c11 -I "$2" -fsyntax-only -x c - <<< '#include <node_api.h>'
    exit 0
fi
[[ $# == 4 && ( $1 == deb || $1 == local ) ]] || fail 'expected deb|local, artifacts, version and destination'
mode=$1
artifacts=$2
version=$3
out=$4
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || fail 'invalid version'
app="$artifacts/linux-unpacked"

require_x64() {
    [[ -f $1 && -x $1 && ! -L $1 ]] || fail "expected executable $1"
    [[ $(od -An -N6 -tx1 "$1" | tr -d ' \n') == 7f454c460201 &&
       $(od -An -j18 -N2 -tx1 "$1" | tr -d ' \n') == 3e00 ]] || fail "expected x86_64 ELF in $1"
}

require_x64 "$app/njcb-harness"
[[ -s $app/resources/app.asar && -s $app/resources/runtime/primary-runtime/runtime.json ]] || fail 'incomplete desktop runtime'
[[ ! -e $app/resources/app-update.yml ]] || fail 'unexpected desktop update feed'
mkdir -p "$out"
stage=$(mktemp -d "$out/.uos-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ $mode == local ]]; then
    input="$artifacts/njcb-harness-$version-linux-x86_64-unsigned.AppImage"
    require_x64 "$input"
    [[ $(od -An -j8 -N3 -tx1 "$input" | tr -d ' \n') == 414902 ]] || fail 'expected a type 2 AppImage'
    filename="njcb-harness-$version-uos-x64-unsigned.AppImage"
    install -m 0755 "$input" "$stage/$filename"
else
    filename="njcb-harness-$version-amd64.deb"
    # Debian sorts '~rc' before the corresponding stable release.
    deb_version=$(printf '%s' "$version" | sed 's/-/~/')
    root="$stage/package"
    mkdir -p "$root/DEBIAN" "$root/opt" "$root/usr/bin"
    cp -a "$app" "$root/opt/njcb-harness"
    chmod -R u=rwX,go=rX "$root/opt/njcb-harness"
    find "$root/opt" -type f -perm /6000 -exec chmod ug-s {} +
    ln -s /opt/njcb-harness/njcb-harness "$root/usr/bin/njcb-harness"
    install -Dm644 "$icon" "$root/usr/share/pixmaps/njcb-harness.png"
    install -Dm644 "$base/njcb-harness.desktop" "$root/usr/share/applications/njcb-harness.desktop"
    cat > "$root/DEBIAN/control" <<EOF
Package: njcb-harness
Version: $deb_version
Architecture: amd64
Section: utils
Priority: optional
Maintainer: 南京银行
Installed-Size: $(du -sk "$root/opt" "$root/usr" | awk '{s+=$1} END {print s}')
Depends: libc6 (>= 2.28), libstdc++6 (>= 8), libgtk-3-0, libnss3, libxss1, libasound2, libgbm1, libxkbcommon0, libatk-bridge2.0-0, libdrm2, libsecret-1-0, libnotify4, libxtst6, xdg-utils, libxcb1, libx11-6, libdbus-1-3, libcups2
Recommends: bubblewrap
Description: NJCB Harness desktop for UnionTech OS
 Desktop client with bundled Node.js and Python runtimes.
EOF
    # Older UOS package managers cannot unpack zstd-compressed Debian archives.
    dpkg-deb --root-owner-group -Zxz -z4 --build "$root" "$stage/$filename"
    [[ $(dpkg-deb -f "$stage/$filename" Architecture) == amd64 &&
       $(dpkg-deb -f "$stage/$filename" Version) == "$deb_version" ]] || fail 'DEB metadata mismatch'
fi
install -m 0755 "$base/check-uos.sh" "$stage/"
install -m 0644 "$base/INSTALL.zh-CN.txt" "$stage/"
(cd "$stage" && sha256sum "$filename" > "$filename.sha256" &&
    { cat "$filename.sha256"; sha256sum check-uos.sh INSTALL.zh-CN.txt; } > SHA256.txt)
for item in "$filename" "$filename.sha256" check-uos.sh INSTALL.zh-CN.txt SHA256.txt; do
    mv -fT "$stage/$item" "$out/$item"
done
(cd "$out" && sha256sum -c SHA256.txt)
echo "UOS amd64: $out/$filename"
