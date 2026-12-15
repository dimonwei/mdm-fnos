#!/usr/bin/env python3
"""Points MDM's git dependencies at the local checkouts under /root/build/gitdeps.

Only the dependency declarations change: every `git = "...", rev = "..."` becomes a `path = "..."`
that resolves to the checkout of exactly that revision. Package versions are left alone, so the
resolved graph stays the one Cargo.lock pins.
"""
import os
import re
import sys

SRC = sys.argv[1] if len(sys.argv) > 1 else "/root/build/src"
DEPS = "/root/build/gitdeps"

# The checkout each git URL was cloned into.
REPO_DIR = {
    "https://github.com/anefzaoui/rqbit.git": "rqbit",
    "https://github.com/ikatson/librqbit-utp.git": "librqbit-utp",
    "https://github.com/storytold/craft-libs": "craft-libs",
    "https://github.com/anefzaoui/egui.git": "egui",
    # 0.6.0 起上游把 winit 的 fork 从 storytold/winit 挪到了 anefzaoui/winit，旧地址留着不碍事。
    "https://github.com/anefzaoui/winit.git": "winit",
    "https://github.com/storytold/winit.git": "winit",
    "https://github.com/anefzaoui/wgpu.git": "wgpu",
}

# 同一仓库要两份检出、按 (URL, rev) 区分的情况：0.6.0 起 [patch.crates-io] 同时钉了
# windows-link 的两个版本（0.2.1 给还依赖它的 windows-rs crate，0.101.0 给 windows-sys 0.101）。
# 两个都从 anefzaoui/windows-link 取，各自一个分支，目录不能混。
REV_DIR = {
    ("https://github.com/anefzaoui/windows-link.git", "e2d5bea2b4d391d0a430a4fd69c07441c6535126"): "windows-link-0.2.1",
    ("https://github.com/anefzaoui/windows-link.git", "0897c4e949e92f18c1419238f69b33a4b3250190"): "windows-link-0.101.0",
}

# 这些键只对 git 依赖有意义，换成 path 之后要去掉。
DROP_KEYS = {"git", "rev", "branch", "tag"}

# Where each package sits inside its checkout, when it is not the checkout's root.
PKG_PATH = {}


def index_packages():
    """Finds every package directory under the checkouts, keyed by (repo dir, package name)."""
    for repo in set(REPO_DIR.values()) | set(REV_DIR.values()):
        base = os.path.join(DEPS, repo)
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in {".git", "target", "node_modules"}]
            if "Cargo.toml" not in filenames:
                continue
            manifest = os.path.join(dirpath, "Cargo.toml")
            try:
                with open(manifest, encoding="utf-8") as f:
                    head = f.read(4096)
            except OSError:
                continue
            m = re.search(r'^\s*name\s*=\s*"([^"]+)"', head, re.M)
            if not m:
                continue
            # A virtual manifest (a workspace root) has no package name of its own.
            PKG_PATH[(repo, m.group(1))] = os.path.relpath(dirpath, base)


def split_inline(text):
    """Splits the inside of an inline table on commas that are not inside strings or brackets."""
    parts, buf, depth, quoted = [], [], 0, False
    i = 0
    while i < len(text):
        c = text[i]
        if quoted:
            buf.append(c)
            if c == "\\" and i + 1 < len(text):
                i += 1
                buf.append(text[i])
            elif c == '"':
                quoted = False
        elif c == '"':
            quoted = True
            buf.append(c)
        elif c in "[{(":
            depth += 1
            buf.append(c)
        elif c in "]})":
            depth -= 1
            buf.append(c)
        elif c == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(c)
        i += 1
    if buf:
        parts.append("".join(buf))
    return [p.strip() for p in parts if p.strip()]


def rewrite(text, file_dir):
    """Replaces each git dependency line with a path dependency, in place."""
    out = []
    changed = 0
    for line in text.splitlines(keepends=True):
        m = re.search(r'git\s*=\s*"([^"]+)"', line)
        if not m:
            out.append(line)
            continue
        url = m.group(1)
        rev_m = re.search(r'rev\s*=\s*"([^"]+)"', line)
        repo = REV_DIR.get((url, rev_m.group(1))) if rev_m else None
        if repo is None:
            repo = REPO_DIR.get(url)
        if repo is None:
            out.append(line)
            continue
        # 有 package = "…" 时那才是 crate 名，前面的名字只是依赖别名（windows-link-0101 就是）。
        pkg_m = re.search(r'package\s*=\s*"([^"]+)"', line)
        name_m = re.match(r'\s*([A-Za-z0-9_\-]+)\s*=', line)
        pkg = pkg_m.group(1) if pkg_m else (name_m.group(1) if name_m else None)
        rel = PKG_PATH.get((repo, pkg))
        if rel is None:
            out.append(line)
            continue
        target = os.path.normpath(os.path.join(DEPS, repo, rel))
        relpath = os.path.relpath(target, file_dir).replace(os.sep, "/")
        # Rewrite the inline table from its parts, so the commas left behind by removing
        # `git` / `rev` can't pile up (`{ path = "…",{, }`).
        eol = ""
        body = line
        if body.endswith("\n"):
            eol = "\n"
            body = body[:-1]
            if body.endswith("\r"):
                body = body[:-1]
                eol = "\r\n"
        body_m = re.match(r'^(\s*[A-Za-z0-9_\-]+\s*=\s*)\{(.*)\}([ \t]*(?:#.*)?)$', body)
        if not body_m:
            out.append(line)
            continue
        prefix, inner, tail = body_m.groups()
        kept = []
        for part in split_inline(inner):
            key = part.split("=", 1)[0].strip()
            if key in DROP_KEYS:
                continue
            kept.append(part)
        new_line = (
            f'{prefix}{{ path = "{relpath}"'
            + "".join(f", {k}" for k in kept)
            + f" }}{tail}{eol}"
        )
        out.append(new_line)
        changed += 1
    return "".join(out), changed


def main():
    index_packages()
    total = 0
    for dirpath, dirnames, filenames in os.walk(SRC):
        dirnames[:] = [d for d in dirnames if d not in {".git", "target", "node_modules"}]
        if "Cargo.toml" not in filenames:
            continue
        manifest = os.path.join(dirpath, "Cargo.toml")
        with open(manifest, encoding="utf-8") as f:
            text = f.read()
        if "git = " not in text:
            continue
        new_text, changed = rewrite(text, dirpath)
        if changed:
            with open(manifest, "w", encoding="utf-8") as f:
                f.write(new_text)
            total += changed
            print(f"  {os.path.relpath(manifest, SRC)}: {changed} dependencies")
    print(f"total {total} dependencies rewritten")


main()
