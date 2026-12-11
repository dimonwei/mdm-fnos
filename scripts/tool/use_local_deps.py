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
    "https://github.com/storytold/winit.git": "winit",
    "https://github.com/anefzaoui/wgpu.git": "wgpu",
}

# Where each package sits inside its checkout, when it is not the checkout's root.
PKG_PATH = {}


def index_packages():
    """Finds every package directory under the checkouts, keyed by (repo dir, package name)."""
    for repo in set(REPO_DIR.values()):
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
        repo = REPO_DIR.get(url)
        if repo is None:
            out.append(line)
            continue
        name_m = re.match(r'\s*([A-Za-z0-9_\-]+)\s*=', line)
        pkg = name_m.group(1) if name_m else None
        rel = PKG_PATH.get((repo, pkg))
        if rel is None:
            out.append(line)
            continue
        target = os.path.normpath(os.path.join(DEPS, repo, rel))
        relpath = os.path.relpath(target, file_dir).replace(os.sep, "/")
        # Keep the rest of the line (version, features, default-features) as it was.
        rest = re.sub(r'\s*git\s*=\s*"[^"]+"', "", line)
        rest = re.sub(r'\s*rev\s*=\s*"[^"]+"', "", rest)
        rest = re.sub(r'\s*branch\s*=\s*"[^"]+"', "", rest)
        # Insert the path right after the `name = ` part.
        new_line = re.sub(
            r'^(\s*[A-Za-z0-9_\-]+\s*=\s*)',
            lambda mm: f'{mm.group(1)}{{ path = "{relpath}",',
            rest,
            count=1,
        )
        # The original ended with ` }`; that closing brace now closes the path dep.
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
