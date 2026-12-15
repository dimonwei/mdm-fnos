#!/bin/bash
# 组装对外发布目录 publish/：只有项目源码，没有测试、没有内部文档、没有历史记录。
#
# 为什么要有这一步：直接用主仓库发布，会把开发过程中的每一步（含真机排查的痕迹、
# 内部审计文档、测试脚本）全部公开，提交记录里还留着当时的路由与地址。
# 所以对外只给一棵干净的树，并重新从一次提交开始。
#
# 用法：
#   bash scripts/build-publish.sh            # 只组装目录
#   bash scripts/build-publish.sh --commit   # 组装 + 建全新 git 历史（单次提交）
set -uo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
PUB="$REPO/publish"
SRC="$REPO/packaging/publish"

MANIFEST="$REPO/packaging/fpk/manifest"
VER=$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$MANIFEST" | head -1)
[ -n "$VER" ] || { echo "读不到版本号"; exit 1; }

echo "版本：$VER"

# 徽章也要按清单重画。徽章上的版本号是印在图里的文字，不重画就一直是旧版本，
# 首页会显示"版本 1.6.2"而下载文件名是 1.6.3——这种自相矛盾只能靠这里杜绝。
PY=$(command -v python3 || command -v python || true)
[ -n "$PY" ] || { echo "没有 python，画不了版本徽章；先把 python 装上再来"; exit 1; }
"$PY" "$REPO/scripts/tool/make-badges.py" "$SRC/assets" > /dev/null

echo "[1/5] 清空旧目录"
rm -rf "$PUB"
mkdir -p "$PUB"

echo "[2/5] 源码：中间层"
mkdir -p "$PUB/apps"
cp -r "$REPO/apps/bridge" "$PUB/apps/bridge"
rm -rf "$PUB/apps/bridge/target" "$PUB/apps/bridge/target-gnu"

echo "[3/5] 源码：前端"
cp -r "$REPO/apps/web" "$PUB/apps/web"
rm -rf "$PUB/apps/web/node_modules" "$PUB/apps/web/dist"

echo "[4/5] 源码：包骨架、补丁、构建脚本、文档"
mkdir -p "$PUB/packaging" "$PUB/scripts/build" "$PUB/scripts/tool"
cp -r "$REPO/packaging/fpk" "$PUB/packaging/fpk"
# 包骨架里的二进制与前端产物是打包时填进去的，源码树里不该有
rm -rf "$PUB/packaging/fpk/app/misterdownloadmanager" \
       "$PUB/packaging/fpk/app/mdm-fnos-bridge" \
       "$PUB/packaging/fpk/app/web"
rm -f "$PUB/packaging/fpk/app/version"

cp -r "$REPO/patches/engine" "$PUB/patches-engine"
mkdir -p "$PUB/patches" && mv "$PUB/patches-engine" "$PUB/patches/engine"

for f in package.sh build-src.sh sync-to-wsl.sh build-publish.sh; do
    [ -f "$REPO/scripts/$f" ] && cp "$REPO/scripts/$f" "$PUB/scripts/$f"
done
cp "$REPO/scripts/build/"*.sh "$PUB/scripts/build/" 2>/dev/null
for f in use_local_deps.py fix-libs.sh mkchecksum.py musl-linker.sh compat.c make-badges.py \
         css-legacy-fallback.mjs oklch-to-hex.py; do
    [ -f "$REPO/scripts/tool/$f" ] && cp "$REPO/scripts/tool/$f" "$PUB/scripts/tool/$f"
done

echo "[5/5] 对外 README、图片与许可证"
cp "$SRC/README.md" "$PUB/README.md"
# README 里的版本号写成占位符，由这里按清单填。以前是手写死的，
# 改版本时漏改过一次，首页徽章和下载文件名就各说各话了。
sed -i "s/{{VERSION}}/$VER/g" "$PUB/README.md"
cp -r "$SRC/assets" "$PUB/assets"
for f in CHANGELOG.md LICENSE .gitattributes .editorconfig; do
    [ -f "$REPO/$f" ] && cp "$REPO/$f" "$PUB/$f"
done

cat > "$PUB/.gitignore" <<'EOF'
node_modules/
dist/
target/
target-gnu/
*.log
.DS_Store
Thumbs.db
.signing/
EOF

# 目录布局与主仓库一致（apps/bridge、apps/web），这样 scripts 里的构建脚本不用改路径

echo
echo "=== 组装完成 ==="
find "$PUB" -maxdepth 1 | sort | sed "s|$PUB|.|"
echo
echo "文件数：$(find "$PUB" -type f | wc -l)   体积：$(du -sh "$PUB" | cut -f1)"

if [ "${1:-}" = "--commit" ]; then
    echo
    echo "=== 建全新历史（单次提交） ==="
    cd "$PUB"
    rm -rf .git
    git init -q -b main
    # 提交身份用公开账号，不用本机那个本地邮箱
    git config user.name "dimonwei"
    git config user.email "dimonwei@user.noreply.gitee.com"
    git add -A
    git commit -q -m "MDM下载器 飞牛移植版 $VER

把 Mister 下载管理器做成飞牛原生应用：引擎（Rust）+ 中间层 + 网页界面，
装完在应用中心点开即可使用。支持 HTTP 与 BT、队列限速、分类整理、远程访问与 MCP 接入。

引擎相对上游的改动以补丁形式放在 patches/engine/，属 GPL-3.0 所说的对应源码。"
    git tag -a "v$VER" -m "v$VER"
    echo "提交：$(git log --oneline)"
    echo "标签：$(git tag -l)"
    echo
    echo "推送（把 <令牌> 换成 Gitee 私人令牌）："
    echo "  cd publish && git push --force https://dimonwei:<令牌>@gitee.com/dimonwei/mdm-fnos.git main:main --tags"
fi
