#!/bin/bash
# 一条命令：源码 → 签名安装包。
#
# 做四件事：同步进 WSL、编桥、容器里打包、把成品收到 packaging/out/。
# 前端产物要先自己编好（npm run build），因为它是 Windows 侧的 Node 工具链，
# 这里不替它跑——跑错环境比不跑更难查。
#
# 用法（在 WSL 里）：
#   bash scripts/package.sh
set -uo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
BUILD=/root/build
OUT="$REPO/packaging/out"

case "$REPO" in
    /mnt/*) : ;;
    *) echo "要在 WSL 里跑（仓库应在 /mnt/c/... 下）"; exit 1 ;;
esac

VER=$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$REPO/packaging/fpk/manifest" | head -1)
[ -n "$VER" ] || { echo "读不到 packaging/fpk/manifest 里的 version"; exit 1; }
# fnpack 的产物文件名取的是 appname，不是固定名。这里跟着 manifest 走，
# 否则一改包名这一步就会找不到文件（第一次改包名就是这么卡住的）。
APPNAME=$(sed -n 's/^appname[[:space:]]*=[[:space:]]*//p' "$REPO/packaging/fpk/manifest" | head -1)
[ -n "$APPNAME" ] || { echo "读不到 packaging/fpk/manifest 里的 appname"; exit 1; }
echo "版本：$VER　包名：$APPNAME"

# 飞牛不接受同版本号覆盖安装——装的时候直接失败，而且报错看不出原因。
# 所以「出过包的版本号」记在一份台账里，重出同一个版本号必须先显式放行。
# 只有换证书重签这类「内容没变、包必须重做」的情况才该放行。
LEDGER="$REPO/packaging/built-versions.txt"
FORCE=0
[ "${1:-}" = "--same-version" ] && FORCE=1
if [ "$FORCE" = "0" ] && [ -f "$LEDGER" ] && grep -qxF "$VER" "$LEDGER"; then
    echo
    echo "版本号 $VER 之前已经出过包了。"
    echo "飞牛不接受同版本号覆盖安装，装的时候会直接失败。"
    echo "把 packaging/fpk/manifest 里的 version 往上加一位再来。"
    echo "（确实只是换证书重签、内容没动，加 --same-version 放行）"
    exit 1
fi

# 1. 前端产物
if [ ! -f "$REPO/apps/web/dist/index.html" ]; then
    echo "前端还没构建。先跑："
    echo "  cd apps/web && npm ci && npm run build"
    exit 1
fi

# 2. 同步
bash "$REPO/scripts/sync-to-wsl.sh" || exit 1

# 3. 编桥
echo
echo "=== 编译桥接层 ==="
# 在容器里编，不是在 WSL 宿主里编：宿主的 Ubuntu 24.04 是 glibc 2.39，
# 编出来的二进制会要求 GLIBC_2.38/2.39，而飞牛（Debian 12）只有 2.36。
# 症状是装上后点启动直接闪退，日志里只有一行 "version `GLIBC_2.38' not found"，
# 从界面上完全看不出是编译环境的问题。容器 mdmbuild 是 Debian bookworm，正好 2.36。
podman exec mdmbuild bash /root/build/build-bridge.sh || exit 1

# 防复发：打包前把两个二进制的 glibc 下限量一遍，比飞牛新的直接拦下。
# 这一条是拿一次真实的闪退换来的，别再省。
echo
echo "=== 核对 glibc 需求（飞牛是 2.36）==="
GLIBC_MAX="2.36"
glibc_needed() {
    objdump -T "$1" 2>/dev/null | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/GLIBC_//' | sort -uV | tail -1
}
glibc_too_new() {
    awk -F. -v a="$1" -v b="$2" 'BEGIN{
        split(a, x, "."); split(b, y, ".")
        if (x[1] > y[1] || (x[1] == y[1] && x[2] > y[2])) exit 0
        exit 1
    }'
}
GLIBC_BAD=0
for bin in "$BUILD/target-gnu/release/misterdownloadmanager" \
           "$BUILD/bridge/target-gnu/release/mdm-fnos-bridge"; do
    [ -f "$bin" ] || { echo "缺少产物：$bin"; exit 1; }
    need=$(glibc_needed "$bin")
    if [ -n "$need" ] && glibc_too_new "$need" "$GLIBC_MAX"; then
        echo "✗ $(basename "$bin") 要求 GLIBC_$need，比飞牛的 $GLIBC_MAX 新"
        GLIBC_BAD=1
    else
        echo "✓ $(basename "$bin") 最高要求 GLIBC_${need:-（无）}"
    fi
done
if [ "$GLIBC_BAD" = "1" ]; then
    echo
    echo "编译环境不对，这个包装上去一定闪退。"
    echo "引擎和桥都要在容器里编，不能在 WSL 宿主里编："
    echo "  podman exec mdmbuild bash /root/build/build-main.sh"
    echo "  podman exec mdmbuild bash /root/build/build-bridge.sh"
    echo "换过环境的话，先清掉 target 再编（增量编译会继续复用旧目标文件）："
    echo "  podman exec mdmbuild rm -rf /root/build/target-gnu /root/build/bridge/target-gnu"
    exit 1
fi

# 4. 打包（在容器里，证书在容器的 /root/.config/fnpack）
echo
echo "=== 打包并签名 ==="
podman exec mdmbuild bash /root/build/build-fpk.sh || exit 1

RAW="$BUILD/fpk/$APPNAME.fpk"
[ -f "$RAW" ] || { echo "容器没产出 $RAW"; exit 1; }

# 5. 收成品：只留最新一版，别的清掉（免得 out/ 越攒越多）
mkdir -p "$OUT"
rm -f "$OUT"/*.fpk
DEST="$OUT/mdm-$VER-signed.fpk"
cp "$RAW" "$DEST"

echo
echo "=== 成品 ==="
ls -lh "$DEST"
echo "sha256：$(sha256sum "$DEST" | cut -d' ' -f1)"

# 6. 对应源码：GPL-3.0 第 6 条要求它和二进制一起给出。
#    以前漏了这一步，声明里只能写「可向分发者索取」——那连书面承诺都算不上。
echo
echo "=== 对应源码 ==="
bash "$REPO/scripts/build-src.sh" || {
    echo "源码包没出成。安装包已经有了，但这份不能少——修好再发。"
    exit 1
}

# 7. 记账：这个版本号已经用掉了，下次想再出同一个号得先升版本。
grep -qxF "$VER" "$LEDGER" 2>/dev/null || echo "$VER" >> "$LEDGER"
