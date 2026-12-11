#!/bin/bash
# 把仓库里的源码与产物同步进 WSL 的构建树（/root/build）。
#
# 为什么要这一步：源码在 Windows 盘上，编译在 WSL 里，两边不是同一个文件系统挂载，
# 所以每次改完都得搬一次。以前靠手工 cp，忘了就编出旧版本——编得通、包也对，
# 只有功能是旧的，最难查。现在固定成一条命令。
#
# 用法（在 WSL 里跑，不是 Windows 的 Git Bash）：
#   bash scripts/sync-to-wsl.sh            # 同步源码 + 骨架 + 前端产物
#   bash scripts/sync-to-wsl.sh --full     # 连第三方依赖一起同步（很慢，一般不用）
set -uo pipefail

# 仓库根：本脚本在 scripts/ 下，往上走一层。
REPO=$(cd "$(dirname "$0")/.." && pwd)
BUILD=/root/build

case "$REPO" in
    /mnt/*) : ;;
    *)
        echo "这个脚本要在 WSL 里跑（仓库路径应形如 /mnt/c/...），当前是 $REPO"
        echo "Windows 上这样调： wsl.exe -e bash -lc 'bash /mnt/c/.../scripts/sync-to-wsl.sh'"
        exit 1
        ;;
esac

FULL=0
[ "${1:-}" = "--full" ] && FULL=1

need() {
    [ -e "$1" ] || { echo "缺少 $1 —— 先把它构建出来"; exit 1; }
}

echo "仓库：$REPO"
echo "构建树：$BUILD"
mkdir -p "$BUILD"

# ---- 1. 桥接层源码 ----
# 只搬源码和锁文件，target 留在 WSL 里，不然每次全量重编。
need "$REPO/apps/bridge/Cargo.toml"
echo "[1/5] 同步桥接层源码"
mkdir -p "$BUILD/bridge/src" "$BUILD/bridge/.cargo"
cp "$REPO/apps/bridge/Cargo.toml" "$BUILD/bridge/Cargo.toml"
[ -f "$REPO/apps/bridge/Cargo.lock" ] && cp "$REPO/apps/bridge/Cargo.lock" "$BUILD/bridge/Cargo.lock"
cp "$REPO/apps/bridge/src/"*.rs "$BUILD/bridge/src/"
if [ -f "$REPO/apps/bridge/.cargo/config.toml" ]; then
    cp "$REPO/apps/bridge/.cargo/config.toml" "$BUILD/bridge/.cargo/config.toml"
fi

# ---- 2. 前端产物 ----
need "$REPO/apps/web/dist/index.html"
echo "[2/5] 同步前端产物"
rm -rf "$BUILD/webdist"
cp -r "$REPO/apps/web/dist" "$BUILD/webdist"

# ---- 3. 包骨架 ----
need "$REPO/packaging/fpk/manifest"
echo "[3/5] 同步包骨架"
rm -rf "$BUILD/fpkskel"
cp -r "$REPO/packaging/fpk" "$BUILD/fpkskel"

# ---- 4. 打包脚本 ----
# 它在容器里跑，读的是 /root/build/build-fpk.sh，所以得摆到那儿去。
echo "[4/5] 同步打包脚本"
cp "$REPO/scripts/build/build-fpk.sh" "$BUILD/build-fpk.sh"

# ---- 5. 第三方依赖（可选） ----
if [ "$FULL" = "1" ] || [ ! -d "$BUILD/gitdeps" ]; then
    echo "[5/5] 同步第三方依赖（这一步慢）"
    need "$REPO/third_party/gitdeps"
    mkdir -p "$BUILD/gitdeps"
    cp -r "$REPO/third_party/gitdeps/." "$BUILD/gitdeps/"
else
    echo "[5/5] 第三方依赖已就位，跳过（要强制同步加 --full）"
fi

echo
echo "同步完成。接下来："
echo "  bash scripts/build/build-bridge.sh                       # 编桥"
echo "  podman exec mdmbuild bash /root/build/build-fpk.sh        # 打包（需先同步到容器）"
