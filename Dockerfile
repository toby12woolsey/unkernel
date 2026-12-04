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

# Reuse the released Wasm kernel. Build the LTS guest from this branch.
RUN mkdir -p vendor/build/bundle \
 && curl -fsSL --retry 3 https://github.com/pithings/unkernel/releases/download/v0.3.0-261202-b033dc7/unkernel.wasm \
      -o vendor/build/bundle/unkernel.wasm \
 && printf '%s  %s\n' afc466ff6a95373c20806ca3f78def37481f80556c396cddfec0cf6cd9e80fae vendor/build/bundle/unkernel.wasm | sha256sum -c - \
 && KW_DISTRO_FORMATS=erofs guest/build.sh distro ubuntu \
 && pnpm test:distro
RUN KW_LOCAL=1 NITRO_PRESET=node-server pnpm build:web

FROM node:26.14.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /src/web/.output/ ./
USER node
EXPOSE 3000
CMD ["node", "server/index.mjs"]
