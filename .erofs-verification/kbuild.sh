#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-only
# Copyright (C) 2026 Unkernel contributors
set -euo pipefail

apt_options=(-o Acquire::Retries=1 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)
apt-get "${apt_options[@]}" update -q
apt-get "${apt_options[@]}" install -y -q --no-install-recommends \
	ca-certificates curl git gcc binutils make flex bison bc libelf-dev python3
install -d -m 0755 /etc/apt/keyrings
curl -fsSL --max-time 45 https://apt.llvm.org/llvm-snapshot.gpg.key -o /etc/apt/keyrings/apt.llvm.org.asc
printf '%s\n' 'deb [signed-by=/etc/apt/keyrings/apt.llvm.org.asc] https://apt.llvm.org/noble/ llvm-toolchain-noble-22 main' >/etc/apt/sources.list.d/llvm-22.list
apt-get "${apt_options[@]}" update -q
apt-get "${apt_options[@]}" install -y -q --no-install-recommends clang-22 lld-22 llvm-22

base=$(sed -n 's/^LINUX_BASE=//p' /src/kernel/build.sh)
git init -q /tmp/linux
git -C /tmp/linux remote add origin https://github.com/gregkh/linux.git
timeout 180 git -C /tmp/linux fetch --depth 1 origin "$base"
git -C /tmp/linux checkout --quiet --detach "$base"
# Take the LZ4 routines from the same checkout used for Wasm Kbuild.
# lz4.c supplies the host shims for page mappings and input padding.
extract_lz4() {
	sed -n '
		/^static int z_erofs_oneshot_prepare_dstpages(/,/^}/p
		/^static void \*z_erofs_lz4_handle_overlap(/,/^}/p
		/^static const char \*__z_erofs_lz4_decompress(/,/^}/p
		/^static void z_erofs_lz4_copy_out(/,/^}/p
		/^static const char \*z_erofs_lz4_decompress(/,/^}/p
	' /tmp/linux/fs/erofs/decompressor.c > "/tmp/$1.inc"
}
extract_lz4 baseline
patches=/src/kernel/patches/linux
mapfile -t series <"$patches/series"
for i in "${!series[@]}"; do series[$i]="$patches/${series[$i]}"; done
git -C /tmp/linux -c user.name=verification -c user.email=verification@localhost am "${series[@]}"
extract_lz4 patched
make_opts=(-C /tmp/linux O=/tmp/linux-out ARCH=wasm CROSS_COMPILE=wasm64-unknown-unknown-
	LLVM=/src/kernel/tools/fake-llvm/ REAL_LLVM=/usr/lib/llvm-22/bin/
	HOSTCC=gcc HOSTLDFLAGS=-fuse-ld=bfd)
make "${make_opts[@]}" kw_defconfig
grep -qx 'CONFIG_VMALLOC_FLAT=y' /tmp/linux-out/.config
make "${make_opts[@]}" -j2 fs/erofs/decompressor.o
/usr/lib/llvm-22/bin/llvm-readobj --file-headers /tmp/linux-out/fs/erofs/decompressor.o
echo "PASS patched EROFS decompressor compiled by real Wasm Kbuild"
