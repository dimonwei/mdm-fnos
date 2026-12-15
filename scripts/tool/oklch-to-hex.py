#!/usr/bin/env python3
# 把样式里的 oklch() 换算成 sRGB 十六进制（带透明度时换算成 rgb(r g b / a%)）。
#
# 为什么要有这个脚本：飞牛 App 的安卓网页视图是 Chromium 104，认不出 oklch()（Chrome 111 才有），
# 变量里写 oklch 时整条声明在取值阶段失效，卡片描边、底色、按钮层次会一起消失，
# 看起来就是「样式坏了」而不是「颜色偏了」。
#
# 用法：python scripts/tool/oklch-to-hex.py <css 文件>...（就地改，先打印替换表）

import math
import re
import sys


def oklch_to_srgb(l, c, h):
    """OKLCH → sRGB（0-255），超出色域的就近截断到 0/255。"""
    a = c * math.cos(math.radians(h))
    b = c * math.sin(math.radians(h))
    l_ = l + 0.3963377774 * a + 0.2158037573 * b
    m_ = l - 0.1055613458 * a - 0.0638541728 * b
    s_ = l - 0.0894841775 * a - 1.2914855480 * b
    l3, m3, s3 = l_ ** 3, m_ ** 3, s_ ** 3
    r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3
    g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3
    bb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3

    def encode(v):
        v = max(0.0, min(1.0, v))
        return 12.92 * v if v <= 0.0031308 else 1.055 * (v ** (1 / 2.4)) - 0.055

    return tuple(int(round(encode(v) * 255)) for v in (r, g, bb))


TOKEN = re.compile(
    r"oklch\(\s*([0-9.]+)(%?)\s+([0-9.]+)\s+([0-9.]+)\s*(?:/\s*([0-9.]+)(%?)\s*)?\)"
)


def convert(m):
    l = float(m.group(1))
    if not m.group(2):
        l = l * 100 if l <= 1.0 else l
    l = l / 100.0
    c = float(m.group(3))
    h = float(m.group(4))
    r, g, b = oklch_to_srgb(l, c, h)
    if m.group(5) is None:
        return "#%02x%02x%02x" % (r, g, b)
    alpha = float(m.group(5))
    alpha = alpha if m.group(6) else alpha * 100
    # 注意：不能用 rstrip("0") 收尾——10% 会被削成 1%，4% 会被削成 4 但 100% 会变 1。
    text = "%g" % round(alpha, 2)
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "rgb(%d %d %d / %s%%)" % (r, g, b, text)


def main(paths):
    for path in paths:
        with open(path, encoding="utf-8", newline="") as fh:
            src = fh.read()
        seen = {}

        def record(m):
            out = convert(m)
            seen[m.group(0)] = out
            return out

        new = TOKEN.sub(record, src)
        if not seen:
            print("%s：没有 oklch()，跳过" % path)
            continue
        print("%s：替换 %d 种取值" % (path, len(seen)))
        for key in sorted(seen):
            print("  %-34s -> %s" % (key, seen[key]))
        with open(path, "w", encoding="utf-8", newline="") as fh:
            fh.write(new)
        leftover = TOKEN.findall(new)
        print("  剩余 oklch()：%d 处；换行符 %s" % (
            len(leftover), "CRLF" if b"\r" in open(path, "rb").read() else "LF"))


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法：python scripts/tool/oklch-to-hex.py <css 文件>...")
        raise SystemExit(1)
    main(sys.argv[1:])
