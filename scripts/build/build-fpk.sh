#!/bin/bash
# 组装飞牛应用包（.fpk）。
#
# 在容器内运行，前提是三部分已经就绪（都由宿主机放进 /root/build）：
#   /root/build/target-gnu/release/misterdownloadmanager     引擎本体
#   /root/build/bridge/target-gnu/release/mdm-fnos-bridge    中间层
#   /root/build/webdist                                       前端产物
#   /root/build/fpkskel                                       包骨架（manifest、图标、脚本、网关配置）
# 产出的 .fpk 留在 /root/build/fpk/ 下，由宿主机取走。
set -euo pipefail

SRC=/root/build/target-gnu/release
BRIDGE=/root/build/bridge/target-gnu/release
WEB=/root/build/webdist
SKEL=/root/build/fpkskel
PKG=/root/build/fpk

for f in "$SRC/misterdownloadmanager" "$BRIDGE/mdm-fnos-bridge" "$WEB/index.html" "$SKEL/manifest"; do
    [ -f "$f" ] || { echo "缺少产物：$f"; exit 1; }
done

rm -rf "$PKG"
mkdir -p "$PKG"
cp -r "$SKEL/." "$PKG/"

# app/ 下的内容整个成为安装后的应用目录，也就是 TRIM_APPDEST 指向的位置。
install -m 755 "$SRC/misterdownloadmanager" "$PKG/app/misterdownloadmanager"
install -m 755 "$BRIDGE/mdm-fnos-bridge" "$PKG/app/mdm-fnos-bridge"

# 版本号也放一份在应用目录里：运行时启动脚本直接读它，不用猜 manifest 装到哪去了。
sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$SKEL/manifest" | head -1 > "$PKG/app/version"

# 前端页面：由中间层从这里发给飞牛网关。
mkdir -p "$PKG/app/web"
cp -r "$WEB/." "$PKG/app/web/"

strip --strip-all "$PKG/app/misterdownloadmanager" "$PKG/app/mdm-fnos-bridge" 2>/dev/null || true
chmod 755 "$PKG"/cmd/*

echo "=== 包内容 ==="
ls -1 "$PKG" "$PKG/app"
echo "=== 体积 ==="
du -sh "$PKG/app/misterdownloadmanager" "$PKG/app/mdm-fnos-bridge" "$PKG/app/web"
echo "=== 总计 ==="
du -sh "$PKG"

cd "$PKG"

# 只出签名包（无签名包不能上架，也不再产出）。
# 证书要先在容器里导入一次：fnpack cert import -key ./developer.key -crt ./developer-signing.crt
if ! fnpack cert status 2>&1 | grep -q "Developer certificate is ready"; then
    echo "没有可用的开发者证书。先在证书目录执行："
    echo "  fnpack cert import -key ./developer.key -crt ./developer-signing.crt"
    exit 1
fi
echo "=== 正在签名打包 ==="
fnpack build 2>&1 | tail -20

ls -lh "$PKG"/*.fpk 2>/dev/null
