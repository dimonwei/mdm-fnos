#!/bin/bash
# 编译 Rust 桥接层（把原生窗口画面送出、把输入送回窗口）。
#
# 容器和 WSL 宿主都能跑：两边工具链位置不一样，这里自己判断，别写死某一个。
# 写死过一次——在宿主上指向不存在的 /root/cargo，rustup 以为没装工具链，
# 悄悄去官方源重装，卡了十几分钟才反应过来。
set -uo pipefail

if [ -d /root/cargo/bin ]; then
    # 容器 mdmbuild：由 container-setup.sh 建立，registry 软链到 /root/build/cargo-home
    CARGO_HOME=/root/cargo
else
    # WSL 宿主
    CARGO_HOME=/root/.cargo
fi
export CARGO_HOME
export RUSTUP_HOME=/root/rustup
export RUSTUP_TOOLCHAIN=stable
export PATH="$CARGO_HOME/bin:$PATH"
export CARGO_TARGET_DIR=/root/build/bridge/target-gnu
export CARGO_NET_RETRY=5
unset LD_LIBRARY_PATH

if ! command -v rustc > /dev/null 2>&1; then
    echo "找不到 rustc。用国内镜像装（几秒钟）："
    echo "  RUSTUP_DIST_SERVER=https://mirrors.tuna.tsinghua.edu.cn/rustup \\"
    echo "    rustup toolchain install stable --profile minimal"
    exit 1
fi

cd /root/build/bridge || exit 1

echo "=== 编译 mdm-fnos-bridge ==="
rustc --version
date
cargo build --release --offline 2>&1 | tail -6
rc=$?
date
ls -lh "$CARGO_TARGET_DIR/release/mdm-fnos-bridge" 2>&1
exit $rc
