#!/bin/bash
# 补齐 xkbcomp 依赖的库到自带运行时目录
set -uo pipefail
R=/root/build/apprt
copied=0
for bin in /usr/bin/xkbcomp; do
    ldd "$bin" 2>/dev/null | awk '/=> \//{print $3}' | while read -r lib; do
        name=$(basename "$lib")
        if [ ! -f "$R/lib/$name" ]; then
            cp -L "$lib" "$R/lib/$name" && echo "补: $name"
        fi
    done
done
echo "--- 现在 lib 目录中 xkb 相关 ---"
ls "$R/lib" | grep -iE "xkb" || echo "无"
