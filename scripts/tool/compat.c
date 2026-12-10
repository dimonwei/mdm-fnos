/* Rust's musl start files ask for the 64-bit time entry points; zig's musl is built without
   them, so they are provided here on top of the ordinary ones.

   futimens is defined as well as its 64-bit name: musl redirects its own declaration to
   __futimens_time64, but the linker here asks for the plain name. */
#include <sys/stat.h>
#include <time.h>
#include <fcntl.h>

int __fstat_time64(int fd, struct stat *st) { return fstat(fd, st); }

int __clock_gettime64(clockid_t clk, struct timespec *ts) { return clock_gettime(clk, ts); }

int __futimens_time64(int fd, const struct timespec ts[2]) {
    return utimensat(fd, NULL, ts, 0);
}

int futimens(int fd, const struct timespec ts[2]) {
    return utimensat(fd, NULL, ts, 0);
}
