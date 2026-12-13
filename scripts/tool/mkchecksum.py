#!/usr/bin/env python3
"""Writes empty .cargo-checksum.json files for every package of a local directory source.

A directory source needs a checksum file per package; the contents are not verified when the
file lists no entries, which is what makes a plain git checkout usable as a vendored source.
"""
import json
import os
import subprocess
import sys

root = sys.argv[1]
total = 0
written = 0

for name in sorted(os.listdir(root)):
    manifest = os.path.join(root, name, "Cargo.toml")
    if not os.path.isfile(manifest):
        continue
    out = subprocess.run(
        ["cargo", "metadata", "--no-deps", "--format-version", "1", "--manifest-path", manifest],
        capture_output=True,
        text=True,
    )
    if out.returncode != 0:
        print(f"  {name}: metadata failed")
        continue
    meta = json.loads(out.stdout)
    packages = meta["packages"]
    count = 0
    for pkg in packages:
        cs = os.path.join(os.path.dirname(pkg["manifest_path"]), ".cargo-checksum.json")
        if not os.path.exists(cs):
            with open(cs, "w") as f:
                json.dump({"files": {}, "package": None}, f)
            count += 1
    total += len(packages)
    written += count
    print(f"  {name}: {len(packages)} packages, {count} checksum files written")

print(f"total {total} packages, {written} checksum files written")
