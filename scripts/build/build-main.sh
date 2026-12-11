#!/bin/bash
# 编译 MDM 本体（glibc 动态链接，目标 x86_64-unknown-linux-gnu）。
# 容器与 WSL 宿主都能跑，工具链位置自己判断。
set -uo pipefail

if [ -d /root/cargo/bin ]; then
    CARGO_HOME=/root/cargo
else
    CARGO_HOME=/root/.cargo
fi
export CARGO_HOME
export RUSTUP_HOME=/root/rustup
export RUSTUP_TOOLCHAIN=stable
export PATH="$CARGO_HOME/bin:$PATH"
export CARGO_TARGET_DIR=/root/build/target-gnu
export CARGO_PROFILE_RELEASE_DEBUG=false
export CARGO_NET_RETRY=5
unset LD_LIBRARY_PATH

cd /root/build/src || exit 1

echo "=== 工具链 ==="
rustc --version
echo "=== 开始编译 mdm-app 与 mdm-cli ==="
date

# 依赖已改为本地路径，锁文件可能需要刷新：先用 --locked 试，失败则放开
cargo build --release --locked -p mdm-app -p mdm-cli
rc=$?
if [ $rc -ne 0 ]; then
  echo "=== --locked 失败（锁文件因本地路径依赖需刷新），改为自动更新锁文件 ==="
  cargo build --release -p mdm-app -p mdm-cli
  rc=$?
fi

echo "=== 主程序编译结束，退出码 $rc ==="
date
ls -lh "$CARGO_TARGET_DIR/release/misterdownloadmanager" "$CARGO_TARGET_DIR/release/misterdownloadmanager-cli" 2>&1
exit $rc
