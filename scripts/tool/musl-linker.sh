#!/bin/sh
# The final link for a musl target.
#
# Rust's musl target passes its own start files (rcrt1.o, crti.o, crtbeginS.o, crtendS.o, crtn.o)
# and asks for a static PIE. Zig's driver adds its own crt1.o on top, which defines `_start` and
# `_start_c` a second time and fails the link; zig's `-nostartfiles` is only a warning and never
# reaches lld.
#
# So Rust's crt1.o is dropped and zig's is used, while crti.o / crtbeginS.o / crtendS.o / crtn.o
# are kept: they are what sets up thread-local storage and the C++ runtime, and without them a
# program that spawns threads cannot start. Zig supplies musl libc and libc++; its C++ runtime is
# libc++, so Rust's `-lstdc++` is renamed below, and `-nodefaultlibs` / `-lc` / `-lunwind` are
# left to zig. The host's glibc and libstdc++ never get into the program.
#
# compat.o supplies the 64-bit time entry points Rust's start files ask for, which zig's musl is
# built without.
args=""
for a in "$@"; do
  case "$a" in
    *self-contained/rcrt1.o) ;;
    -nodefaultlibs|-lunwind|-lc) ;;
    -lstdc++) args="$args -lc++" ;;
    *) args="$args \"$a\"" ;;
  esac
done
eval exec /root/zigenv/bin/python -m ziglang cc -target x86_64-linux-musl $args /root/build/compat.o
