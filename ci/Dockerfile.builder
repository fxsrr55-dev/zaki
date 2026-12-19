# Builder for the OpenCode Infinite Electron desktop artifacts (win-x64 exe, linux-x64 AppImage).
# The image is linux/amd64 and runs under qemu-user on an arm64 host.
# Build context is this directory: cd ci && DOCKER_BUILDKIT=0 docker build -t opencode-infinite-builder:amd64 -f Dockerfile.builder .
FROM --platform=linux/amd64 ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8

RUN dpkg --add-architecture i386 \
&& apt-get update \
&& apt-get install -y --no-install-recommends \
ca-certificates curl git unzip zip xz-utils file bzip2 \
build-essential pkg-config libssl-dev nasm \
mingw-w64 wine wine64 wine32:i386 rpm \
&& rm -rf /var/lib/apt/lists/* \
&& { command -v wine >/dev/null 2>&1 || ln -sf /usr/bin/wine64 /usr/local/bin/wine; }

# Node 22 (electron-builder / electron-vite helpers)
ARG NODE_VERSION=22.14.0
RUN curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
| tar -xJ -C /usr/local --strip-components=1 \
&& node --version && npm --version

# Bun 1.4.4 — the version pinned by opencode-app/package.json. Baseline build: qemu's AVX2 is not trusted.
ARG BUN_VERSION=1.4.4
RUN curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64-baseline.zip" \
&& unzip -q /tmp/bun.zip -d /tmp/bun \
&& install -m 0755 "/tmp/bun/bun-linux-x64-baseline/bun" /usr/local/bin/bun \
&& rm -rf /tmp/bun /tmp/bun.zip \
&& bun --version

# qemu-user on aarch64 hands out mmap addresses with bit 47 set; x86_64 runtime code (Bun's
# JavaScriptCore, rustc/LLVM, ...) sign-extends/masks pointers to 47 bits and crashes. Keep
# hintless mappings below 2^47 for the whole image.
COPY fixmmap.c /tmp/fixmmap.c
RUN gcc -shared -fPIC -O2 -o /usr/local/lib/libfixmmap.so /tmp/fixmmap.c -ldl \
&& rm -f /tmp/fixmmap.c \
&& printf '%s\n' '#!/bin/sh' 'exec /usr/local/bin/bun x "$@"' > /usr/local/bin/bunx \
&& chmod 0755 /usr/local/bin/bunx

ENV LD_PRELOAD=/usr/local/lib/libfixmmap.so

# Rust: host target for the linux napi addons, windows-gnu target for the cross-built win addons.
ENV RUSTUP_HOME=/usr/local/rustup \
CARGO_HOME=/usr/local/cargo \
PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain stable \
&& rustup target add x86_64-pc-windows-gnu \
&& rustc --version && cargo --version

# cargo-xwin/clang-cl/lld-link cross-compile the Windows napi addons to x86_64-pc-windows-msvc.
# The prebuilt cargo-xwin binary is a static musl build.
ARG CARGO_XWIN_VERSION=0.25.0
RUN apt-get update \
&& apt-get install -y --no-install-recommends clang lld llvm \
&& rm -rf /var/lib/apt/lists/* \
&& curl -fsSL "https://github.com/rust-cross/cargo-xwin/releases/download/v${CARGO_XWIN_VERSION}/cargo-xwin-v${CARGO_XWIN_VERSION}.x86_64-unknown-linux-musl.tar.gz" \
| tar -xz -C /tmp \
&& install -m 0755 /tmp/cargo-xwin /usr/local/bin/cargo-xwin \
&& rm -f /tmp/cargo-xwin \
&& rustup target add x86_64-pc-windows-msvc \
&& cargo xwin --version \
&& bun --version \
&& bun -e 'console.log("bun js ok")'
