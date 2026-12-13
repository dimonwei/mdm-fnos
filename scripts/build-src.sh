#!/bin/bash
# 出一份「完整对应源码」压缩包，和 .fpk 放在同一处。
#
# 为什么需要它：应用是以目标代码（.fpk）分发的，GPL-3.0 第 6 条要求同时给出
# 「完整的对应源码」。原来那份 src.tar.gz 只有上游的 75 MB，而本移植版新增的
# 三个部分（桥接层、前端、打包骨架）恰恰没在里面——缺的正好是自己写的那几块，
# 这种声明是站不住的。
#
# 为什么把上游那份原样嵌进来而不解开重压：
# 解开 189 MB 再压回去，慢且没必要；而且保留上游原始压缩包，来路最清楚。
#
# 为什么第三方依赖不打包：它们全是未改动的上游发布版，版本在 Cargo.lock /
# package-lock.json 里钉死，任何人都能按版本号从 crates.io、npm、GitHub 取到。
# 这两份锁文件都在包里，README-SOURCE.md 里也写明了取法——这是通行的做法。
#
# 用法（Git Bash 或 WSL 都行）：
#   bash scripts/build-src.sh
set -uo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
OUT="$REPO/packaging/out"
MANIFEST="$REPO/packaging/fpk/manifest"

VER=$(sed -n 's/^version[[:space:]]*=[[:space:]]*//p' "$MANIFEST" | head -1)
[ -n "$VER" ] || { echo "读不到 packaging/fpk/manifest 里的 version"; exit 1; }
echo "版本：$VER"

UPSTREAM="$REPO/third_party/src.tar.gz"
[ -f "$UPSTREAM" ] || { echo "缺少上游源码包：$UPSTREAM"; exit 1; }
[ -f "$REPO/apps/bridge/src/main.rs" ] || { echo "缺少桥接层源码"; exit 1; }
[ -d "$REPO/apps/web/src" ] || { echo "缺少前端源码"; exit 1; }

STAGE_ROOT=$(mktemp -d)
# 出错也要把临时目录收干净，不然会攒一堆几百 MB 的垃圾。
trap 'rm -rf "$STAGE_ROOT"' EXIT
STAGE="$STAGE_ROOT/mdm-$VER-source"
mkdir -p "$STAGE"

echo "[1/6] 桥接层"
mkdir -p "$STAGE/fnos-bridge"
cp "$REPO/apps/bridge/Cargo.toml" "$STAGE/fnos-bridge/"
[ -f "$REPO/apps/bridge/Cargo.lock" ] && cp "$REPO/apps/bridge/Cargo.lock" "$STAGE/fnos-bridge/"
cp -r "$REPO/apps/bridge/src" "$STAGE/fnos-bridge/src"
[ -d "$REPO/apps/bridge/.cargo" ] && cp -r "$REPO/apps/bridge/.cargo" "$STAGE/fnos-bridge/.cargo"

echo "[2/6] 前端"
mkdir -p "$STAGE/frontend"
for f in package.json package-lock.json tsconfig.json tsconfig.app.json tsconfig.node.json \
         vite.config.ts index.html components.json .oxlintrc.json README.md; do
    [ -f "$REPO/apps/web/$f" ] && cp "$REPO/apps/web/$f" "$STAGE/frontend/$f"
done
cp -r "$REPO/apps/web/src" "$STAGE/frontend/src"
# 许可证原文要跟着源码走：再分发时这些东西不能少。
[ -d "$REPO/apps/web/public/licenses" ] && cp -r "$REPO/apps/web/public/licenses" "$STAGE/frontend/licenses"

echo "[3/6] 打包骨架与构建脚本"
mkdir -p "$STAGE/packaging" "$STAGE/scripts/build"
cp -r "$REPO/packaging/fpk" "$STAGE/packaging/fpk"
for f in package.sh sync-to-wsl.sh build-src.sh; do
    [ -f "$REPO/scripts/$f" ] && cp "$REPO/scripts/$f" "$STAGE/scripts/$f"
done
cp "$REPO/scripts/build/"*.sh "$STAGE/scripts/build/" 2>/dev/null
[ -d "$REPO/scripts/tool" ] && cp -r "$REPO/scripts/tool" "$STAGE/scripts/tool"
# 自检脚本也算源码的一部分：拿到源码的人得能自己验证包。
[ -f "$REPO/tests/packaging/verify-fpk.sh" ] && {
    mkdir -p "$STAGE/tests/packaging"
    cp "$REPO/tests/packaging/verify-fpk.sh" "$STAGE/tests/packaging/"
}

echo "[4/6] 许可证与文档"
for f in LICENSE CHANGELOG.md README.md .gitattributes .editorconfig; do
    [ -f "$REPO/$f" ] && cp "$REPO/$f" "$STAGE/$f"
done

echo "[5/6] 上游源码（原样嵌入，不解开重压）+ 引擎侧的移植补丁"
mkdir -p "$STAGE/upstream"
cp "$UPSTREAM" "$STAGE/upstream/misterdownloadmanager-main.tar.gz"
# 引擎不是上游原样编的：打的是 patches/engine/ 里那三个补丁。
# 补丁属于「完整的对应源码」，缺了它，拿包的人编不出与安装包里一致的引擎。
if [ -d "$REPO/patches/engine" ]; then
    mkdir -p "$STAGE/patches"
    cp -r "$REPO/patches/engine" "$STAGE/patches/engine"
else
    echo "缺少 patches/engine —— GPL 对应源码会不完整，停止"
    exit 1
fi

echo "[6/6] 说明文件"
cat > "$STAGE/README-SOURCE.md" <<EOF
# MDM下载器 飞牛移植版 —— 对应源码

版本：$VER
本文件是 GPL-3.0 第 6 条所说的「对应源码」说明。

## 这个包里有什么

| 目录 | 内容 |
|---|---|
| \`fnos-bridge/\` | 飞牛中间层（Rust）。把页面发给飞牛网关，并把 \`/api\` 转给引擎；MCP 服务也在这里 |
| \`frontend/\` | 网页界面（React + TypeScript + Vite） |
| \`packaging/\` | 应用包骨架：\`manifest\`、启动停止脚本、网关配置、图标 |
| \`scripts/\` | 构建脚本：编桥、同步构建树、打包签名、出这份源码包 |
| \`tests/\` | 打包自检脚本（\`verify-fpk.sh\`） |
| \`patches/engine/\` | 引擎相对上游的三处改动（补丁形式）。**安装包里的引擎就是打过它之后编的** |
| \`upstream/\` | 上游 Mister 下载管理器的完整源码（原样压缩包，未改动） |
| \`LICENSE\` | GPL-3.0 全文 |

## 怎么把它变成可运行的程序

1. 解出 \`upstream/misterdownloadmanager-main.tar.gz\`，依次打上 \`patches/engine/\` 里的
   三个补丁（补丁怎么打、每个补丁改了什么，见 \`patches/engine/README.md\`），
   再按上游自己的 README 编出引擎本体；
2. 进 \`fnos-bridge/\`，\`cargo build --release\`；
3. 进 \`frontend/\`，\`npm ci && npm run build\`；
4. 按 \`scripts/package.sh\` 的步骤组装、签名。

## 第三方依赖

引擎与中间层依赖的 crate、界面依赖的 npm 包，都是**未改动的上游发布版**，
版本分别在 \`upstream/\` 里的 \`Cargo.lock\`、\`fnos-bridge/Cargo.lock\`、
\`frontend/package-lock.json\` 中钉死，可照版本号从 crates.io、npm、GitHub 取回。
移植过程对引擎的改动一共三个文件，全部以补丁形式放在 \`patches/engine/\`，
改了什么、为什么改都写在里面的 README 中，没有任何删改上游逻辑的改动。

## 许可

本移植版同样以 GPL-3.0 发布。再分发时请一并保留本目录与 \`LICENSE\`。
EOF

echo "正在压缩…"
mkdir -p "$OUT"
DEST="$OUT/mdm-$VER-source.tar.gz"
# 只留最新一版，跟 package.sh 对 .fpk 的做法一致：out/ 是成品出口，不攒历史。
rm -f "$OUT"/mdm-*-source.tar.gz
tar czf "$DEST" -C "$STAGE_ROOT" "mdm-$VER-source" || {
    echo "压缩失败"
    exit 1
}

echo
echo "=== 成品 ==="
ls -lh "$DEST"
echo "sha256：$(sha256sum "$DEST" | cut -d' ' -f1)"
echo
echo "=== 包内顶层 ==="
tar tzf "$DEST" | awk -F/ 'NF<=2 && $2!=""' | head -20
