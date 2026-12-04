#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Unkernel contributors
# Build Ubuntu Base 26.04 LTS for the same overlay boot as Alpine and Debian.
set -euo pipefail

. "$(dirname "$0")/../../lib/env.sh"
. "$guest/lib/stage.sh"
. "$guest/lib/image.sh"
here="$guest/distro/ubuntu"
. "$here/pins.sh"
umask 022

[ -f "$base_bundle" ] ||
	{ echo "ubuntu: build the base bundle first (kernel/build.sh base): $base_bundle" >&2; exit 1; }

distro_unpack ubuntu UBUNTU
install_tree "$here/rootfs" "$stage"
chmod 440 "$stage/etc/sudoers.d/kw-user"
for action in poweroff reboot halt; do
	ln -sfn kw-power "$stage/usr/local/sbin/$action"
done
echo unkernel > "$stage/etc/hostname"
# The base's DHCP client writes the resolver from the guest's lease.
rm -f "$stage/etc/resolv.conf"
install_common "$stage"

# Install signed Ubuntu packages in a boot of the staged tree. Use a fixed
# archive snapshot for the build and leave the guest's APT sources unchanged.
# APT can establish TLS before the guest's ca-certificates is installed.
gen=ubuntu-aptgen
cleanup() {
	rm -rf "$stage/kw-build"
	rm -f "$distro_out/$gen".{erofs,tar,id,packages.tar,removed}
}
trap cleanup EXIT
mkdir "$stage/kw-build"
install -m 644 /etc/ssl/certs/ca-certificates.crt "$stage/kw-build/ca-certificates.crt"
cat > "$stage/kw-build/ubuntu-snapshot.sources" <<EOF
Types: deb
URIs: https://snapshot.ubuntu.com/ubuntu/$UBUNTU_APT_SNAPSHOT/
Suites: $UBUNTU_SUITE $UBUNTU_SUITE-updates $UBUNTU_SUITE-security $UBUNTU_SUITE-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
Check-Valid-Until: no
EOF
(KW_DISTRO_FORMATS=erofs KW_EROFS_COMPRESS=none KW_DISTRO_HINT=0 KW_DISTRO_TRACE=0 \
	distro_images "$gen" "$stage" "$UBUNTU_TARBALL" "ubuntu-$UBUNTU_VERSION")

node "$guest/tools/vm-run.ts" "$base_bundle" "$distro_out/$gen.erofs" --net --mem 1024 --timeout 900 \
	--get /tmp/kw-packages.tar="$distro_out/$gen.packages.tar" \
	--get /tmp/kw-removed="$distro_out/$gen.removed" "
	set -eu
	export DEBIAN_FRONTEND=noninteractive
	apt_snapshot() {
		apt-get -o Dir::Etc::sourcelist=/kw-build/ubuntu-snapshot.sources -o Dir::Etc::sourceparts=- \
			-o Acquire::https::CAInfo=/kw-build/ca-certificates.crt \
			-o Acquire::Languages=none \"\$@\"
	}
	touch /tmp/kw-stamp
	apt_snapshot -o APT::Update::Error-Mode=any update
	apt_snapshot -y --no-install-recommends install ca-certificates curl libatomic1 sudo-rs zstd
	test -x /usr/bin/sudo
	cd /run/kw-lower/kw/tmp/upper
	find . -mindepth 1 -cnewer /tmp/kw-stamp -type c | sort > /tmp/kw-removed
	find . -mindepth 1 -cnewer /tmp/kw-stamp ! -type c ! -path './var/log/*' \
		! -path './var/cache/apt/*' ! -path './var/lib/apt/lists/*' \
		! -path ./var/cache/ldconfig/aux-cache | sort > /tmp/kw-files
	tar -cf /tmp/kw-packages.tar --no-recursion --numeric-owner -T /tmp/kw-files
"

while read -r p; do rm -rf "${stage:?}/${p#./}"; done < "$distro_out/$gen.removed"
tar -xpf "$distro_out/$gen.packages.tar" -C "$stage" --no-same-owner
cleanup
trap - EXIT

# The base's rc gives the guest's input devices to this group.
if ! grep -q '^input:' "$stage/etc/group"; then
	gid=$(awk -F: '$3 >= 100 && $3 < 1000 { used[$3] = 1 }
		END { for (i = 100; i < 1000; i++) if (!used[i]) { print i; exit } }' "$stage/etc/group")
	[ -n "$gid" ] || { echo "ubuntu: no system group ID for input" >&2; exit 1; }
	echo "input:x:$gid:" >> "$stage/etc/group"
	[ ! -f "$stage/etc/gshadow" ] || echo 'input:!::' >> "$stage/etc/gshadow"
fi
printf '\n%s\n' '[ -r /usr/lib/kw/shrc ] && . /usr/lib/kw/shrc' >> "$stage/etc/bash.bashrc"
install_user "$stage" /bin/bash sudo audio video input users
install_readme "$stage" ubuntu NAME="Ubuntu 26.04 LTS" USERLAND="glibc, bash" PKG="sudo apt install" \
	MIRROR="Ubuntu's" DISTRO=ubuntu REPO=https://github.com/pithings/unkernel

# Use an existing boot record when supplied. Otherwise generate one in the
# build output, so a fresh checkout still makes a prefetchable browser image.
if [ "${KW_DISTRO_HINT:-1}" != 0 ] && [ -z "${KW_DISTRO_TRACE:-}" ] && [ ! -f "$here/boot-files" ]; then
	mkdir -p "$distro_out/ubuntu-trace"
	KW_DISTRO_DIR="$distro_out/ubuntu-trace" KW_DISTRO_TRACE=1 \
		distro_images ubuntu "$stage" "$UBUNTU_TARBALL" "ubuntu-$UBUNTU_VERSION" "${user_owner[@]}"
else
	distro_images ubuntu "$stage" "$UBUNTU_TARBALL" "ubuntu-$UBUNTU_VERSION" "${user_owner[@]}"
fi
