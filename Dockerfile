FROM ubuntu:24.04 AS erofs-kbuild
COPY kernel/ /src/kernel/
COPY .erofs-verification/kbuild.sh /tmp/kbuild.sh
RUN ( timeout 420 bash /tmp/kbuild.sh || printf 'Wasm Kbuild verification stopped with status %s\n' "$?" ) > /tmp/kbuild-results.txt 2>&1 \
 && tail -45 /tmp/kbuild-results.txt

FROM debian:bookworm-slim AS erofs-verification
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev liblz4-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /proof
COPY .erofs-verification/ ./
RUN gcc -std=gnu11 -Werror=implicit-function-declaration -O2 original.c -llz4 -o original \
 && gcc -std=gnu11 -Werror=implicit-function-declaration -O2 patched.c -llz4 -o patched \
 && ./original baseline > erofs-results.txt \
 && ./patched patched >> erofs-results.txt \
 && cat erofs-results.txt

FROM node:26.14.0-bookworm-slim AS build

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
COPY . .
RUN npm install --global pnpm@12.14.0 \
 && pnpm install --frozen-lockfile

# Reuse verified release assets and build the new guest from this checkout.
ARG KW_BUNDLE_URL=https://github.com/pithings/unkernel/releases/download/v0.3.0-261202-b033dc7/unkernel.wasm
ARG KW_BUNDLE_SHA256=afc466ff6a95373c20806ca3f78def37481f80556c396cddfec0cf6cd9e80fae
RUN set -eu; \
    release=https://github.com/pithings/unkernel/releases/download/v0.3.0-261202-b033dc7; \
    fetch() { curl -fsSL --retry 3 "$1" -o "$2"; printf '%s  %s\n' "$3" "$2" | sha256sum -c -; }; \
    mkdir -p vendor/build/bundle vendor/build/distro vendor/build/gl-wasm vendor/build/vk; \
    fetch "$KW_BUNDLE_URL" vendor/build/bundle/unkernel.wasm "$KW_BUNDLE_SHA256"; \
    fetch "$release/alpine.erofs" vendor/build/distro/alpine.erofs 2826402c876e22d1ac0fa07d9324eb66273234aaaf8e81b8b8521db517e3c395; \
    fetch "$release/debian.erofs" vendor/build/distro/debian.erofs 3287d779063081d036e1e616ef0b41c601736ad46ad778ad048644a26eaa7450; \
    fetch "$release/distros.json" /tmp/released-distros.json a9040dbdb94399e183118b2d789edbca8082f53ff76bc264d099df0978319bf5; \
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
    fetch "$release/kwvk-naga.wasm" vendor/build/vk/kwvk-naga.wasm 03231fb0ca6ce2214b9152739e6589c7713c6c2dba1f1226d0fb974ca8731f63; \
    KW_DISTRO_FORMATS=erofs guest/build.sh distro ubuntu \
 && UNKERNEL_TEST_UBUNTU_PREFETCH=1 pnpm test:distro \
 && pnpm test:block
ARG KW_WISP=""
RUN KW_LOCAL=1 KW_DEFAULT_DISTRO=ubuntu KW_WISP="$KW_WISP" KW_UBUNTU_APT_PROXY=1 NITRO_PRESET=node-server pnpm build:web


FROM build AS checks
RUN pnpm typecheck && pnpm typecheck:web \
 && node --test web/test/open.test.ts web/test/desktop.test.ts web/test/autosuspend.test.ts web/test/ubuntu-apt.test.ts \
 && pnpm test:net && pnpm test:http && pnpm test:ws && pnpm test:tty \
 && UNKERNEL_TEST_CONCURRENCY=2 node --test --test-name-pattern='snapshot|sync\(\)|local Wisp|direct networking|distro image|aborted during the boot|rejects device objects' --test-skip-pattern='2 GiB' test/api.test.ts
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium \
 && rm -rf /var/lib/apt/lists/*
RUN KW_DEFAULT_DISTRO=ubuntu node web/test/headless.mjs --only desktop,nojspi,fetch404,modfail,lowmem \
 && node web/test/data.mjs --mb 1 \
 && node .erofs-verification/browser.mjs \
 && echo 'SDK, web and headless checks passed' > /tmp/recheck-results.txt

FROM node:26.14.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /src/web/.output/ ./
COPY --from=erofs-verification /proof/erofs-results.txt /tmp/erofs-results.txt
COPY --from=checks /tmp/recheck-results.txt /tmp/recheck-results.txt
COPY --from=erofs-kbuild /tmp/kbuild-results.txt /tmp/kbuild-results.txt
USER node
EXPOSE 3000
CMD ["node", "server/index.mjs"]
