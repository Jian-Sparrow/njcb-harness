#!/bin/sh
# 在普通用户的桌面会话中运行。仅检查本机环境，不联网或修改系统设置。
set -u
export LC_ALL=C
result=0

unsupported() {
    printf '不兼容  %s\n' "$1"
    result=1
}

unknown() {
    printf '待核实  %s\n' "$1"
    if [ "$result" = 0 ]; then result=2; fi
}

check_version() {
    printf '%s  %s（最低 %s）\n' "$1" "${2:-未知}" "$3"
    if ! printf '%s\n' "$2" | grep -Eq '^[0-9]+(\.[0-9]+)+$'; then
        unknown "无法读取 $1 版本。"
        return
    fi
    dpkg --compare-versions "$2" ge "$3"
    case $? in
        0) return ;;
        1) unsupported "$1 低于 $3。" ;;
        *) unknown "无法比较 $1 版本。" ;;
    esac
}

if [ "$(uname -s)" != Linux ]; then
    unsupported '请在目标 Linux 桌面运行。'
    exit 1
fi
if [ -r /etc/os-release ]; then
    grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release
fi
if [ -r /etc/os-version ]; then
    grep -E '^(MajorVersion|MinorVersion|EditionName|SystemName)=' /etc/os-version
fi
machine=$(uname -m)
arch=$(dpkg --print-architecture 2>/dev/null || true)
printf '处理器架构  %s   DEB 架构  %s\n' "$machine" "${arch:-未知}"
if [ "$machine" != x86_64 ] || { [ -n "$arch" ] && [ "$arch" != amd64 ]; }; then
    unsupported '本发行包仅适用 x86_64 / amd64。'
    exit 1
fi
if [ -z "$arch" ]; then
    unknown '无法通过 dpkg 确认 DEB 架构。'
    exit 2
fi

kernel=$(uname -r)
check_version 'Linux 内核' "${kernel%%-*}" 4.18
libc=$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc //p')
check_version glibc "$libc" 2.28
cxx=
for lib in /usr/lib/x86_64-linux-gnu/libstdc++.so.6 /lib/x86_64-linux-gnu/libstdc++.so.6; do
    if [ -r "$lib" ]; then
        cxx=$(grep -aoE 'GLIBCXX_[0-9]+\.[0-9]+\.[0-9]+' "$lib" | sort -Vu | tail -n 1)
        break
    fi
done
check_version 'libstdc++ GLIBCXX' "${cxx#GLIBCXX_}" 3.4.25
if [ "$result" = 0 ] && { dpkg --compare-versions "$libc" lt 2.32 ||
    dpkg --compare-versions "${cxx#GLIBCXX_}" lt 3.4.29; }; then
    echo '提示  当前可选的 SenseVoice 本地语音识别需要 glibc 2.32 和 GLIBCXX_3.4.29。请先验证文字对话和文档功能。'
fi

printf '桌面会话  %s\n' "${XDG_SESSION_TYPE:-未知}"
if command -v dpkg-query >/dev/null 2>&1; then
    missing=
    for package in libgtk-3-0 libnss3 libxss1 libasound2 libgbm1 libxkbcommon0 \
        libatk-bridge2.0-0 libdrm2 libsecret-1-0 libnotify4 libxtst6 xdg-utils \
        libxcb1 libx11-6 libdbus-1-3 libcups2; do
        if [ "$(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null)" != installed ]; then
            missing="$missing $package"
        fi
    done
    if [ -n "$missing" ]; then
        printf '提示  未检测到以下常用包，请 IT 核实替代包或安装依赖。\n%s\n' "$missing"
    fi
else
    echo '提示  缺少 dpkg-query，无法核实桌面依赖。'
fi
if [ -c /dev/fuse ] && [ -r /dev/fuse ] && [ -w /dev/fuse ]; then
    echo 'AppImage  /dev/fuse 可读写。'
else
    echo '提示  /dev/fuse 不可用，可能影响 AppImage 挂载。DEB 安装不依赖 FUSE。'
fi
if [ "$(id -u)" = 0 ]; then
    echo '提示  请改用普通账号运行本脚本，以便检查桌面和工具沙箱。'
else
    if unshare -Ur true 2>/dev/null; then
        echo '用户命名空间  探测通过。'
    else
        echo '提示  用户命名空间探测失败或缺少 unshare，启动前请联系 IT 核实 Chromium 沙箱。'
    fi
    if bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent -- true 2>/dev/null; then
        echo '工具沙箱  bwrap 探测通过。'
    else
        echo '提示  bwrap 不可用，请核实受限工具能否在沙箱中运行。'
    fi
fi
case "$result" in
    0) echo '基础版本符合要求。请核实以上提示并在目标机验证桌面启动和工具执行。' ;;
    1) echo '基础环境不兼容，请暂停安装并联系 IT。' ;;
    2) echo '关键信息不完整，请联系 IT 核实环境。' ;;
esac
exit "$result"
