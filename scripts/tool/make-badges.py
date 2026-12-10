#!/usr/bin/env python3
"""出上下文小徽章（shields 风格）的 SVG，本地生成、不依赖 shields.io。

外部徽章服务在国内经常连不上，私有仓库里的图也拉不到，
所以徽章直接做成仓库里的 SVG 文件，README 用相对路径引用，永远能显示。
"""
import os
import sys

FONT = "font-family=\"-apple-system,BlinkMacSystemFont,'Segoe UI',Verdana,'PingFang SC','Microsoft YaHei',sans-serif\""
H = 20


def text_w(s, size):
    """粗估文本宽度：中文按整字宽，ASCII 按 0.6 个字宽。"""
    total = 0.0
    for ch in s:
        total += 1.0 if ord(ch) > 0x2E80 else 0.6
    return total * size


def badge(label, value, color, label_color="#5a5a5a"):
    size = 10.5
    lw = round(text_w(label, size) + 16)
    vw = round(text_w(value, size) + 16)
    total = lw + vw
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{total}" height="{H}" role="img" aria-label="{label}: {value}">
  <title>{label}: {value}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#fff" stop-opacity=".16"/>
    <stop offset="1" stop-color="#000" stop-opacity=".06"/>
  </linearGradient>
  <clipPath id="r"><rect width="{total}" height="{H}" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="{lw}" height="{H}" fill="{label_color}"/>
    <rect x="{lw}" width="{vw}" height="{H}" fill="{color}"/>
    <rect width="{total}" height="{H}" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" {FONT} font-size="{size}">
    <text x="{lw / 2:.1f}" y="14" textLength="{lw - 14}" lengthAdjust="spacingAndGlyphs">{label}</text>
    <text x="{lw + vw / 2:.1f}" y="14" textLength="{vw - 14}" lengthAdjust="spacingAndGlyphs">{value}</text>
  </g>
</svg>
"""


def manifest_version(repo_root):
    """从 packaging/fpk/manifest 读版本号。

    以前这里是写死的字符串，改版本号时忘了改，徽章就会一直停在旧版本上——
    这种"两份版本号各说各话"的问题，只能靠单点来源杜绝。
    """
    path = os.path.join(repo_root, "packaging", "fpk", "manifest")
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.strip().startswith("version"):
                return line.split("=", 1)[1].strip()
    raise SystemExit("packaging/fpk/manifest 里找不到 version")


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "packaging/publish/assets"
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    ver = manifest_version(repo_root)
    os.makedirs(out, exist_ok=True)
    items = [
        ("version", "版本", ver, "#2563eb"),
        ("license", "许可证", "GPL-3.0", "#e8590c"),
        ("platform", "平台", "飞牛 x86", "#0d9488"),
        ("engine", "引擎", "Rust", "#b7410e"),
        ("ui", "界面", "React + TS", "#0891b2"),
        ("size", "安装包", "31 MB", "#7c3aed"),
    ]
    for slug, label, value, color in items:
        path = os.path.join(out, f"badge-{slug}.svg")
        with open(path, "w", encoding="utf-8") as f:
            f.write(badge(label, value, color))
        print("写了", path)


if __name__ == "__main__":
    main()
