#!/bin/bash
# 收集虚拟显示所需的一切，做成自包含目录（不依赖飞牛系统里的任何库或工具）
# 用途：让 MDM 的原生窗口在一个没有显示器的环境里真实绘制，再由桥接层把画面送出
set -uo pipefail

OUT=/root/build/apprt
rm -rf "$OUT"
mkdir -p "$OUT/bin" "$OUT/lib/dri" "$OUT/share"

# 1. 二进制
#    Xvfb      虚拟显示服务器（程序在这里开窗）
#    xkbcomp   键盘布局编译器（X 服务器启动时必调，见下面的补丁说明）
#    xdotool   把鼠标与键盘事件送进窗口
#    xclip     把文字放进虚拟显示的剪贴板，让程序自己的「粘贴」能用
for b in /usr/bin/Xvfb /usr/bin/xkbcomp /usr/bin/xdotool /usr/bin/xclip; do
    [ -f "$b" ] && cp -L "$b" "$OUT/bin/" && echo "已复制 $(basename "$b")"
done

# 2. 改掉 X 服务器里写死的 xkbcomp 路径
#    Xvfb 内部把键盘编译器的位置固定成了「/usr/bin/」+ xkbcomp，飞牛上那个目录不归应用管，
#    往那里写就是弄脏设备。这里把该目录字段原地清空（9 字节换成 9 个 NUL，长度不变，
#    ELF 不错位），它便只找裸名「xkbcomp」，由启动脚本给的 PATH 落到本目录的副本上。
python3 - <<'PY'
p = "/root/build/apprt/bin/Xvfb"
d = open(p, "rb").read()
old = b"/usr/bin\x00"                      # 9 字节
if d.count(old) != 1:
    raise SystemExit(f"补丁位置异常：命中 {d.count(old)} 次")
new = b"\x00" * 9
assert len(new) == len(old)
open(p, "wb").write(d.replace(old, new))
print("已把 Xvfb 的 xkbcomp 目录字段置空（等长替换，共 %d 字节）" % len(old))
PY
chmod +x "$OUT/bin/Xvfb"

# 3. 依赖库闭包：按 ldd 实际解析到的路径逐个复制
copy_libs() {
    local f="$1"
    ldd "$f" 2>/dev/null | awk '/=> \//{print $3}' | while read -r lib; do
        [ -f "$lib" ] || continue
        local name
        name=$(basename "$lib")
        [ -f "$OUT/lib/$name" ] && continue
        cp -L "$lib" "$OUT/lib/$name"
    done
}
for b in "$OUT"/bin/*; do copy_libs "$b"; done

# 4. 开窗时才按名字加载的库（静态依赖表里看不到，缺一个就开不了窗）
for m in \
    libxkbcommon-x11.so.0 libxkbcommon.so.0 libXcursor.so.1 libXrandr.so.2 \
    libXi.so.6 libXinerama.so.1 libXfixes.so.3 libXext.so.6 libX11.so.6 \
    libX11-xcb.so.1 libxcb.so.1 libGL.so.1 libEGL.so.1 libGLX.so.0 \
    libGLdispatch.so.0 libOpenGL.so.0 libxkbfile.so.1; do
    if [ -f "/usr/lib/x86_64-linux-gnu/$m" ]; then
        cp -L "/usr/lib/x86_64-linux-gnu/$m" "$OUT/lib/" 2>/dev/null
    fi
done
for f in "$OUT/lib"/*.so*; do copy_libs "$f"; done

# 5. Mesa 软件渲染：这台机器没有显卡，界面靠 CPU 画出来
cp -L /usr/lib/x86_64-linux-gnu/dri/swrast_dri.so "$OUT/lib/dri/" 2>/dev/null && echo "已复制 swrast 驱动"
for m in libGLX_mesa.so.0 libEGL_mesa.so.6 libgallium_dri.so libglapi.so.0; do
    [ -f "/usr/lib/x86_64-linux-gnu/$m" ] && cp -L "/usr/lib/x86_64-linux-gnu/$m" "$OUT/lib/" && echo "已复制 $m"
done
for f in "$OUT/lib/dri/"*.so "$OUT/lib/libGLX_mesa.so.0" "$OUT/lib/libEGL_mesa.so.6"; do
    [ -f "$f" ] && copy_libs "$f"
done

# 6. glvnd 与 Mesa 的配置数据
mkdir -p "$OUT/share/glvnd/egl_vendor.d" "$OUT/share/drirc.d"
cp /usr/share/glvnd/egl_vendor.d/50_mesa.json "$OUT/share/glvnd/egl_vendor.d/" 2>/dev/null && echo "已复制 egl_vendor.d"
cp /usr/share/drirc.d/*.conf "$OUT/share/drirc.d/" 2>/dev/null && echo "已复制 drirc"

# 7. 键盘布局数据：X 服务器用 -xkbdir 指向这里，程序用 XKB_CONFIG_ROOT 指向这里，
#    两者都不必碰系统目录
mkdir -p "$OUT/share/X11"
cp -r /usr/share/X11/xkb "$OUT/share/X11/" 2>/dev/null && echo "已复制 xkb 键盘数据($(du -sh "$OUT/share/X11/xkb" | cut -f1))"

echo
echo "=== 汇总 ==="
du -sh "$OUT" "$OUT/lib"
echo "二进制：$(ls "$OUT/bin" | tr '\n' ' ')"
echo "库文件数：$(ls "$OUT/lib"/*.so* 2>/dev/null | wc -l)"
