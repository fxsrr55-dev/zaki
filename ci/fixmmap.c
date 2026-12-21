// qemu-user on aarch64 forwards guest mmap() to the host kernel, whose user address space is
// 48 bits, and returns addresses with bit 47 set. Real x86_64 kernels stay below 2^47 unless the
// caller asks for a hint above it. Bun's JavaScriptCore (gigacage) and rustc/LLVM mask or
// sign-extend returned pointers to 47 bits and crash. Keep hintless mappings below 2^47.
//
// A fixed ring of hints fails once a process (rustc) has >127 mappings: every recycled hint is
// already occupied and the kernel falls back to a high address. Use a monotonic bump pointer in
// the low region instead (1 TiB..80 TiB, below the usual x86_64 PIE base at ~0x5555... / 85 TiB).
#define _GNU_SOURCE
#include <dlfcn.h>
#include <sys/mman.h>
#include <sys/types.h>
#include <stdint.h>
#include <stddef.h>
#include <errno.h>

#define LOW_LIMIT 0x800000000000ULL
#define BUMP_START 0x10000000000ULL
#define BUMP_LIMIT 0x500000000000ULL
#define PAGE_SIZE 4096ULL
#define GAP_SIZE 0x10000ULL

static void *(*real_mmap)(void *, size_t, int, int, int, off_t);
static void *(*real_mmap64)(void *, size_t, int, int, int, off_t);
static uintptr_t bump = BUMP_START;

static void init_real(void) {
  if (!real_mmap) real_mmap = dlsym(RTLD_NEXT, "mmap");
  if (!real_mmap64) real_mmap64 = dlsym(RTLD_NEXT, "mmap64");
}

static uintptr_t reserve(size_t len) {
  size_t span = (len + PAGE_SIZE - 1) & ~(PAGE_SIZE - 1);
  if (span < PAGE_SIZE) span = PAGE_SIZE;
  span += GAP_SIZE;
  return __sync_fetch_and_add(&bump, (uintptr_t)span);
}

static void *mmap_impl(void *addr, size_t len, int prot, int flags, int fd, off_t off, int is64) {
  init_real();
  // Keep explicit benign hints (linker -T, ld.so, mmap with a caller-chosen address when free):
  // honour them and only fall back to the low bump region when the kernel returns a high address.
#ifdef MAP_FIXED_NOREPLACE
  if (flags & (MAP_FIXED | MAP_FIXED_NOREPLACE)) {
#else
  if (flags & MAP_FIXED) {
#endif
    return is64 ? real_mmap64(addr, len, prot, flags, fd, off)
                : real_mmap(addr, len, prot, flags, fd, off);
  }
#ifdef MAP_32BIT
  if (flags & MAP_32BIT) {
    return is64 ? real_mmap64(addr, len, prot, flags, fd, off)
                : real_mmap(addr, len, prot, flags, fd, off);
  }
#endif
  if (addr != NULL) {
    void *p = is64 ? real_mmap64(addr, len, prot, flags, fd, off)
                   : real_mmap(addr, len, prot, flags, fd, off);
    if (p != MAP_FAILED && (uintptr_t)p < LOW_LIMIT) return p;
    if (p != MAP_FAILED) munmap(p, len);
  }
  for (int i = 0; i < 1024; i++) {
    uintptr_t candidate = reserve(len);
    if (candidate + len >= BUMP_LIMIT) break;
    void *p = is64 ? real_mmap64((void *)candidate, len, prot, flags, fd, off)
                   : real_mmap((void *)candidate, len, prot, flags, fd, off);
    if (p == MAP_FAILED) {
      if (errno == ENOMEM || errno == EEXIST) continue;
      return p;
    }
    if ((uintptr_t)p < LOW_LIMIT) return p;
    // The hint was occupied and the kernel picked a high address; drop it and try the next slot.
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
