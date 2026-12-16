FROM ubuntu:24.04 AS erofs-kbuild
COPY kernel/ /src/kernel/
COPY .erofs-verification/kbuild.sh /tmp/kbuild.sh
RUN status=0; timeout 420 bash /tmp/kbuild.sh > /tmp/kbuild-results.txt 2>&1 || status=$?; \
    tail -45 /tmp/kbuild-results.txt; \
    exit "$status"

FROM debian:bookworm-slim AS erofs-verification
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev liblz4-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /proof
COPY .erofs-verification/lz4.c ./
COPY --from=erofs-kbuild /tmp/baseline.inc /tmp/patched.inc ./
RUN cp baseline.inc decompressor.inc \
 && gcc -std=gnu11 -Werror=implicit-function-declaration -O2 lz4.c -llz4 -o original \
 && cp patched.inc decompressor.inc \
 && gcc -std=gnu11 -Werror=implicit-function-declaration -O2 lz4.c -llz4 -o patched \
 && ./original baseline > erofs-results.txt \
 && ./patched patched >> erofs-results.txt \
 && cat erofs-results.txt

FROM node:26.14.0-bookworm-slim AS toolchain

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git patch python3 xz-utils zstd \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sum=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00 ;; \
      aarch64) sum=ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17 ;; \
      *) echo "Unsupported build architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://ziglang.org/download/0.16.0/zig-$arch-linux-0.16.0.tar.xz" -o /tmp/zig.tar.xz; \
    printf '%s  %s\n' "$sum" /tmp/zig.tar.xz | sha256sum -c -; \
    mkdir -p /opt/zig; \
    tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1; \
    rm /tmp/zig.tar.xz
ENV PATH="/opt/zig:$PATH"

WORKDIR /src

# Bookworm's QEMU 7 disagrees on FJCVTZS. Use the static reference from
# Trixie, which agrees with QEMU 11 on all 144 floating-point forms.
FROM debian:trixie-slim AS qemu-reference
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-user \
 && rm -rf /var/lib/apt/lists/*

# Keep the CPU checks independent of the web and distro layers, so a
# page-only change reuses the previous run. QEMU supplies the reference.
FROM toolchain AS cpu-checks
RUN apt-get update \
 && apt-get install -y --no-install-recommends llvm-14 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=qemu-reference /usr/bin/qemu-aarch64 /usr/local/bin/qemu-aarch64
ENV PATH="/usr/lib/llvm-14/bin:$PATH"
# The pinned Binaryen of kernel/build.sh lowers the JIT harness to memory32,
# as the kernel is, for a64-test.mjs. With WASM_OPT set, a missing or
# failing lowering fails the checks instead of skipping that mode.
COPY kernel/build.sh /tmp/kernel-build.sh
RUN set -eux; \
    eval "$(grep -E '^BINARYEN_(VERSION|SHA256_(x86_64|aarch64))=[0-9a-f]+$' /tmp/kernel-build.sh)"; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sum="$BINARYEN_SHA256_x86_64" ;; \
      aarch64) sum="$BINARYEN_SHA256_aarch64" ;; \
      *) echo "Unsupported build architecture: $arch" >&2; exit 1 ;; \
    esac; \
    v="version_$BINARYEN_VERSION"; \
    curl -fsSL --retry 3 "https://github.com/WebAssembly/binaryen/releases/download/$v/binaryen-$v-$arch-linux.tar.gz" -o /tmp/binaryen.tar.gz; \
    printf '%s  %s\n' "$sum" /tmp/binaryen.tar.gz | sha256sum -c -; \
    mkdir -p /opt/binaryen; \
    tar -xzf /tmp/binaryen.tar.gz -C /opt/binaryen --strip-components=1; \
    rm /tmp/binaryen.tar.gz /tmp/kernel-build.sh; \
    /opt/binaryen/bin/wasm-opt --version; \
    /opt/binaryen/bin/wasm-opt --help | grep -q -- --table64-lowering
ENV WASM_OPT=/opt/binaryen/bin/wasm-opt
COPY build.zig build.zig.zon ./
COPY src/ ./src/
COPY include/ ./include/
COPY test/guest/a64/ ./test/guest/a64/
COPY test/guest/kbench.c ./test/guest/
COPY test/a64-test.mjs test/a64-simd-fuzz.mjs test/kwemu-unit-wasm.mjs test/kwemu-jit-host.mjs ./test/
RUN qemu-aarch64 --version && llvm-mc --version >/dev/null \
 && zig build test -j2 --summary all \
 && node test/a64-simd-fuzz.mjs 1000 \
 && node test/a64-simd-fuzz.mjs --fp 1000 \
 && echo 'A64 and SIMD checks passed' > /tmp/cpu-results.txt

# The base initramfs of this checkout: base.cpio for the bundle and
# base-test.cpio (with kwtest and abitest) for the kernel checks.
FROM toolchain AS guest-base
RUN apt-get update \
 && apt-get install -y --no-install-recommends binutils \
 && rm -rf /var/lib/apt/lists/*
COPY kernel/tools/ ./kernel/tools/
COPY guest/ ./guest/
COPY gl/bridge/ ./gl/bridge/
COPY vk/ ./vk/
COPY va/ ./va/
COPY test/vk/guest/ ./test/vk/guest/
RUN KW_RELEASE=1 guest/base/build.sh

# The patched wasm-ld the kernels link with, built as the release workflow
# builds it (clang 22 from apt.llvm.org). Only its own inputs invalidate
# this layer: it takes about an hour on two cores. lld is linked
# statically, so the LLVM sources and build tree are dropped.
FROM ubuntu:24.04 AS kernel-toolchain
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl git gcc g++ make cmake ninja-build \
      flex bison bc m4 perl python3 libelf-dev xz-utils zstd bzip2 e2fsprogs patch; \
    install -d -m 0755 /etc/apt/keyrings; \
    curl -fsSL --retry 3 https://apt.llvm.org/llvm-snapshot.gpg.key -o /etc/apt/keyrings/apt.llvm.org.asc; \
    echo 'deb [signed-by=/etc/apt/keyrings/apt.llvm.org.asc] https://apt.llvm.org/noble/ llvm-toolchain-noble-22 main' \
      > /etc/apt/sources.list.d/llvm-22.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends clang-22 lld-22 llvm-22; \
    rm -rf /var/lib/apt/lists/*
COPY --from=toolchain /usr/local/bin/node /usr/local/bin/node
COPY --from=toolchain /opt/zig /opt/zig
ENV PATH="/usr/lib/llvm-22/bin:/opt/zig:$PATH"
WORKDIR /src
COPY kernel/build.sh ./kernel/
COPY kernel/tools/env.sh ./kernel/tools/
COPY kernel/patches/llvm/ ./kernel/patches/llvm/
RUN set -eux; \
    kernel/build.sh toolchain; \
    mv vendor/build/lld22/bin/lld /tmp/lld; \
    rm -rf vendor/build/lld22 vendor/src/llvm22; \
    mkdir -p vendor/build/lld22/bin; \
    mv /tmp/lld vendor/build/lld22/bin/lld; \
    vendor/toolchain/bin/wasm-ld --version

# The UP and SMP kernels of this checkout (its kernel patches and kwemu),
# bundled with its base initramfs and the data disk template. The kernel
# tree comes from a mirror of kernel.org's stable tree, at the same commit.
FROM kernel-toolchain AS kernel
ENV LINUX_REPO=https://github.com/gregkh/linux.git
COPY build.zig build.zig.zon ./
COPY src/ ./src/
COPY include/ ./include/
COPY test/guest/a64/ ./test/guest/a64/
COPY test/guest/kbench.c ./test/guest/
COPY kernel/ ./kernel/
RUN kernel/build.sh kernel && kernel/build.sh smp
# The bundle and data disk tools use the SDK's disk and patch code.
COPY js/ ./js/
COPY --from=guest-base /src/vendor/build/initramfs/base.cpio /src/vendor/build/initramfs/base-test.cpio ./vendor/build/initramfs/
# The template, then the bundle (UP kernel, base.cpio, the template and the
# patch to the SMP kernel, which KW_SMP=1 requires).
RUN KW_SMP=1 kernel/build.sh datadisk \
 && ls -l vendor/build/bundle/unkernel.wasm \
 && sha256sum vendor/build/bundle/unkernel.wasm

FROM toolchain AS build
COPY . .
RUN npm install --global pnpm@12.14.0 \
 && pnpm install --frozen-lockfile

# This checkout's kernel bundle with its guest and Ubuntu image; Alpine,
# Debian and the GL and Vulkan renderers come from the release.
COPY --from=kernel /src/vendor/build/bundle/unkernel.wasm vendor/build/bundle/
COPY --from=kernel /src/vendor/build/initramfs/ vendor/build/initramfs/
RUN set -eu; \
    release=https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6; \
    fetch() { curl -fsSL --retry 3 "$1" -o "$2"; printf '%s  %s\n' "$3" "$2" | sha256sum -c -; }; \
    mkdir -p vendor/build/distro vendor/build/gl-wasm vendor/build/vk; \
    fetch "$release/alpine.erofs" vendor/build/distro/alpine.erofs 562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc; \
    fetch "$release/debian.erofs" vendor/build/distro/debian.erofs 15c80aff5089bf6cbcd82964bcecafa1bea5086aa526170bcbd4974b947cdf78; \
    fetch "$release/distros.json" /tmp/released-distros.json dfc6d8fa14157817715307b45925764fd30ccd0a7bacc7ececda778d1adf2d01; \
    node --input-type=module -e ' \
      import { readFileSync, writeFileSync } from "node:fs"; \
      const release = JSON.parse(readFileSync("/tmp/released-distros.json", "utf8")); \
      for (const name of ["alpine", "debian"]) { \
        const entry = release.distros.find(d => d.name === name && d.file === `${name}.erofs`); \
        if (!entry?.image) throw new Error(`Missing released image id for ${name}`); \
        writeFileSync(`vendor/build/distro/${name}.id`, `${entry.image}\n`); \
      }'; \
    fetch "$release/virgl.mjs" vendor/build/gl-wasm/virgl.mjs ab244c6bbd34b22a36a3042b01acb92412d109ef7f6ca61c41abc1b2d8276115; \
    fetch "$release/virgl.wasm" vendor/build/gl-wasm/virgl.wasm 8d0fa5ff9ac7c9360f82fd3d88b530e2d9510076d0d6fef0a7ff2cb344d35979; \
    fetch "$release/kwvk-naga.wasm" vendor/build/vk/kwvk-naga.wasm 62e1aaeb43fcff7eb0696137816f6f3de628294565f44d89e73e672c51c0efae; \
    KW_DISTRO_FORMATS=erofs guest/build.sh distro ubuntu \
 && UNKERNEL_TEST_UBUNTU_PREFETCH=1 pnpm test:distro \
 && pnpm test:block
ARG KW_WISP=""
RUN KW_LOCAL=1 KW_DEFAULT_DISTRO=ubuntu KW_WISP="$KW_WISP" KW_UBUNTU_APT_PROXY=1 NITRO_PRESET=node-server pnpm build:web


FROM build AS checks
# Exercise the read-only cache case as an unprivileged user.
USER node
RUN node --test test/distro-fetch.test.ts
USER root
RUN pnpm typecheck && pnpm typecheck:web && pnpm test:jit \
 && node --test --test-concurrency=2 web/test/*.test.ts test/9p.test.ts test/simd.test.ts \
      test/audio*.test.ts test/camera*.test.ts test/display.test.ts test/output.test.ts \
      test/gl-gpu.test.ts test/vk.test.ts test/va*.test.ts test/*-host.test.ts \
      test/tailscale-crypto.test.ts test/tailscale-noise.test.ts test/tailscale-wireguard.test.ts \
      test/tailscale-client.test.ts test/tailscale-control.test.ts test/tailscale-derp.test.ts test/tailscale-h2.test.ts \
      test/tailscale-guest.test.ts test/tailscale-exit.test.ts \
 && pnpm test:net && pnpm test:http && pnpm test:ws && pnpm test:tty \
 && UNKERNEL_TEST_CONCURRENCY=2 node --test --test-name-pattern='snapshot|sync\(\)|local Wisp|direct networking|distro image|aborted during the boot|rejects device objects|more disks than|kernel URL is revalidated' --test-skip-pattern='2 GiB' test/api.test.ts
RUN node --test --test-concurrency=1 test/profile.test.ts test/serial.test.ts test/usb.test.ts test/bluetooth.test.ts
# The kernel's checks on this bundle, as the release workflow runs them:
# kwtest (vfork parking among them) and abitest on one CPU and on two.
RUN set -eu; \
    for cpus in 1 2; do \
      for t in kwtest abitest; do \
        status=0; \
        node js/cli.ts --timeout 900 --smp "$cpus" --initrd base-test \
          --append "console=hvc0 rdinit=/usr/bin/$t" </dev/null > /tmp/$t.log 2>&1 || status=$?; \
        grep -v '^ok' /tmp/$t.log | tail -40; \
        [ "$status" = 0 ] && grep -q "$t: 0 failure(s)" /tmp/$t.log \
          || { echo "$t on $cpus CPU(s) failed (exit $status)"; exit 1; }; \
      done; \
    done
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium \
 && rm -rf /var/lib/apt/lists/*
RUN KW_DEFAULT_DISTRO=ubuntu node web/test/headless.mjs --only desktop,nojspi,fetch404,modfail,lowmem,term-find,term-resize,term-resume \
 && node web/test/net.mjs --only nonet \
 && node web/test/data.mjs --mb 1 \
 && node .erofs-verification/browser.mjs \
 && echo 'SDK, web and headless checks passed' > /tmp/recheck-results.txt

FROM node:26.14.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /src/web/.output/ ./
COPY --from=erofs-verification /proof/erofs-results.txt /tmp/erofs-results.txt
COPY --from=checks /tmp/recheck-results.txt /tmp/recheck-results.txt
COPY --from=cpu-checks /tmp/cpu-results.txt /tmp/cpu-results.txt
COPY --from=erofs-kbuild /tmp/kbuild-results.txt /tmp/kbuild-results.txt
USER node
EXPOSE 3000
CMD ["node", "server/index.mjs"]
