#!/bin/bash
# 在 Debian 12 容器内准备 Rust 编译环境
set -euxo pipefail

# 1. apt 换成阿里云 IPv4 源（官方源在此网络下只解析到 IPv6，不可达）
cat > /etc/apt/sources.list.d/debian.sources <<'EOF'
Types: deb
URIs: https://mirrors.aliyun.com/debian
Suites: bookworm bookworm-updates
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg

Types: deb
URIs: https://mirrors.aliyun.com/debian-security
Suites: bookworm-security
Components: main
Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg
EOF

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git build-essential pkg-config \
  cmake clang libclang-dev perl python3

# 2. rustup（走 rsproxy 镜像，与 Debian 12 的 glibc 2.36 匹配）
export RUSTUP_HOME=/root/rustup
export CARGO_HOME=/root/cargo
export RUSTUP_DIST_SERVER=https://rsproxy.cn
export RUSTUP_UPDATE_ROOT=https://rsproxy.cn/rustup
curl -sSf --max-time 60 https://rsproxy.cn/rustup/dist/x86_64-unknown-linux-gnu/rustup-init -o /tmp/rustup-init
chmod +x /tmp/rustup-init
/tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain stable
/root/cargo/bin/rustc --version
/root/cargo/bin/cargo --version

# 3. 复用宿主已下载的 crate 缓存（软链接进容器内的 CARGO_HOME）
mkdir -p /root/cargo/registry /root/cargo/git
rm -rf /root/cargo/registry /root/cargo/git
ln -sfn /root/build/cargo-home/registry /root/cargo/registry
ln -sfn /root/build/cargo-home/git /root/cargo/git

echo "=== 环境就绪 ==="
