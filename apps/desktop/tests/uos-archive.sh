#!/usr/bin/env bash
# Packaging fixture only. The two installed programs are the system's true binary.
set -euo pipefail
base=$(cd "$(dirname "$0")/../packaging/uos" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if bash "$base/assemble.sh" check "$work/no-node-headers"; then exit 1; fi
printf '#!/bin/sh\necho glibc 2.28\n' > "$work/getconf"
chmod +x "$work/getconf"
PATH="$work:$PATH" sh "$base/check-uos.sh" > "$work/probe.txt"
grep -q 'SenseVoice' "$work/probe.txt"
source_dir="$work/build space"
app=$source_dir/linux-unpacked
out="$work/output space"
mkdir -p "$app/resources/runtime/primary-runtime" "$app/locales"
cp /bin/true "$app/njcb-harness"
cp /bin/true "$app/chrome-sandbox"
chmod 4755 "$app/chrome-sandbox"
echo test > "$app/resources/app.asar"
echo '{"platform":"linux","arch":"x64"}' > "$app/resources/runtime/primary-runtime/runtime.json"
ln -s ../resources/app.asar "$app/locales/link"
assemble() {
    bash "$base/assemble.sh" "$1" "$source_dir" "$2" "$out"
}
assemble deb 0.3.0-rc.3
file="$out/njcb-harness-0.3.0-rc.3-amd64.deb"
[[ $(dpkg-deb -f "$file" Architecture) == amd64 ]]
[[ $(dpkg-deb -f "$file" Package) == njcb-harness ]]
[[ $(dpkg-deb -f "$file" Version) == 0.3.0~rc.3 ]]
dpkg --compare-versions "$(dpkg-deb -f "$file" Version)" lt 0.3.0
dpkg-deb -c "$file" | awk '$2 != "root/root" {exit 1}'
dpkg-deb -x "$file" "$work/extracted"
desktop="$work/extracted/usr/share/applications/njcb-harness.desktop"
grep -Fx 'Exec=/opt/njcb-harness/njcb-harness %U' "$desktop"
grep -Fx 'MimeType=x-scheme-handler/dsh;' "$desktop"
grep -Fx 'Categories=Office;' "$desktop"
grep -Fx 'StartupWMClass=njcb-harness' "$desktop"
[[ -x "$work/extracted/opt/njcb-harness/njcb-harness" ]]
[[ -L "$work/extracted/usr/bin/njcb-harness" ]]
[[ -e "$work/extracted/opt/njcb-harness/locales/link" ]]
[[ ! -u "$work/extracted/opt/njcb-harness/chrome-sandbox" ]]
[[ -u "$app/chrome-sandbox" ]]
[[ -s "$work/extracted/usr/share/pixmaps/njcb-harness.png" ]]
[[ -f "$out/check-uos.sh" && -f "$out/INSTALL.zh-CN.txt" ]]
(cd "$out" && sha256sum -c SHA256.txt)
[[ -s $file.sha256 ]]
# An unrelated AppImage, an active update provider or a foreign ELF must not get published.
cp /bin/true "$source_dir/njcb-harness-0.2.0-linux-x86_64-unsigned.AppImage"
if assemble local 0.3.0-rc.3; then exit 1; fi
echo update > "$app/resources/app-update.yml"
if assemble deb 0.3.0; then exit 1; fi
rm "$app/resources/app-update.yml"
printf '\267\000' | dd of="$app/njcb-harness" bs=1 seek=18 conv=notrunc status=none
if assemble deb 0.3.0; then exit 1; fi
[[ ! -e "$out/njcb-harness-0.3.0-amd64.deb" ]]
(cd "$out" && sha256sum -c SHA256.txt)
cp /bin/true "$app/njcb-harness"
image="$source_dir/njcb-harness-0.3.0-rc.3-linux-x86_64-unsigned.AppImage"
cp /bin/true "$image"
if assemble local 0.3.0-rc.3; then exit 1; fi
printf 'AI\002' | dd of="$image" bs=1 seek=8 conv=notrunc status=none
assemble local 0.3.0-rc.3
[[ -x "$out/njcb-harness-0.3.0-rc.3-uos-x64-unsigned.AppImage" ]]
(cd "$out" && sha256sum -c SHA256.txt && sha256sum -c "$file.sha256")
