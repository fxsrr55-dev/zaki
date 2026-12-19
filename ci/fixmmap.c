// qemu-user on aarch64 forwards guest mmap() to the host kernel, whose user address space is
// 48 bits, and returns addresses with bit 47 set. Real x86_64 kernels stay below 2^47 unless the
// caller asks for a hint above it. Bun's JavaScriptCore (gigacage) and LLVM mask/sign-extend
// returned pointers to 47 bits and crash. Keep hintless mappings below 2^47.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <sys/mman.h>
#include <sys/types.h>
#include <stdint.h>
#include <stddef.h>
#include <errno.h>

#define LOW_LIMIT 0x800000000000ULL
#define HINT_TOP 0x7f0000000000ULL
#define HINT_STEP 0x10000000000ULL

static void *(*real_mmap)(void *, size_t, int, int, int, off_t);
static void *(*real_mmap64)(void *, size_t, int, int, int, off_t);

static void init_real(void) {
  if (!real_mmap) real_mmap = dlsym(RTLD_NEXT, "mmap");
  if (!real_mmap64) real_mmap64 = dlsym(RTLD_NEXT, "mmap64");
}

static void *mmap_impl(void *addr, size_t len, int prot, int flags, int fd, off_t off, int is64) {
  init_real();
  if ((flags & MAP_FIXED) || (addr != NULL && (uintptr_t)addr < LOW_LIMIT)) {
    return is64 ? real_mmap64(addr, len, prot, flags, fd, off)
                : real_mmap(addr, len, prot, flags, fd, off);
  }
  static uintptr_t next = HINT_TOP;
  for (int i = 0; i < 127; i++) {
    uintptr_t hint = next;
    next = hint > HINT_STEP ? hint - HINT_STEP : HINT_TOP;
    void *p = is64 ? real_mmap64((void *)hint, len, prot, flags, fd, off)
                   : real_mmap((void *)hint, len, prot, flags, fd, off);
    if (p == MAP_FAILED) {
      if (errno == ENOMEM) continue;
      return p;
    }
    if ((uintptr_t)p < LOW_LIMIT) return p;
    // The host ignored the hint; drop it and try the next slot.
    munmap(p, len);
  }
  errno = ENOMEM;
  return MAP_FAILED;
}

void *mmap(void *addr, size_t len, int prot, int flags, int fd, off_t off) {
  return mmap_impl(addr, len, prot, flags, fd, off, 0);
}

void *mmap64(void *addr, size_t len, int prot, int flags, int fd, off_t off) {
  return mmap_impl(addr, len, prot, flags, fd, off, 1);
}
