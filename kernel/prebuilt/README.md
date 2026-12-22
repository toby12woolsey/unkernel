# kernel/prebuilt/

`unkernel.wasm` is the kernel bundle the Docker image runs (`Dockerfile`):
the UP kernel (`vmlinux32.wasm`), a release base initramfs (`KW_RELEASE=1`),
the boot command line, the data disk template and the patch to the SMP
kernel, as `kernel/build.sh` makes them from this repository. The Docker
build checks the file against `KW_BUNDLE_SHA256` and gives it the
checkout's own base initramfs (`.erofs-verification/rebundle.mjs`). The
page, the guest programs and the Ubuntu image are built from the checkout,
and the `checks` stage runs kwtest and abitest on the bundle, on one CPU and
on two (about 15 seconds).

## Why a committed build

The Docker image does not compile the kernel. That needs the patched
wasm-ld (LLVM's lld with `patches/llvm/`) and both kernels: 28 and 11
minutes on Railway, which stops a build after 40 minutes (measured
2026-12-16). The newest release of pithings/unkernel
(v0.3.0-261211-8c60aa6) predates two of the kernel's fixes: a vfork child
is parked only once it has exec'd or exited, and the kernel reports the end
of a sync (`wasm_sync_end`). The image therefore does not use that
release's bundle. The file is committed so that the image builds from the
repository alone.

## The bundle here

| | |
| --- | --- |
| SHA-256 | `56c6caa0b378223abceccf48aaeb15b4cba87ae188e88af6d17d79a08a12603b` (13,790,374 bytes), the Dockerfile's `KW_BUNDLE_SHA256` |
| Build id | `#423116bd6e79` (banner: `Linux version 7.3.8+ (unkernel@unkernel) (clang version 22.1.8 ..., LLD 22.1.8 ...) #423116bd6e79`) |
| UP kernel | the first 9,787,767 bytes, SHA-256 `772de8944e302d308ac907881eb16decb74920d4d667116363be6fb64a0116c4` |
| Toolchain | clang 22.1.8 (conda-forge build), wasm-ld from LLVM 22.1.8 with `patches/llvm/`, Zig 0.16.0, Binaryen 134.a |

`strings kernel/prebuilt/unkernel.wasm | grep -m1 'Linux version'` prints
the banner. Its build id is a hash of everything the kernel is built from
(`build.sh`, `kernel_stamps`):

- the patched kernel tree;
- kwemu (`src/`, `include/`, `build.zig`, `build.zig.zon`);
- `patches/llvm/` and `tools/fake-llvm/`;
- the Zig version.

A kernel build prints the id of the tree first (`kernel stamps: #...`).
When it differs from the bundle's, the image runs an older kernel than the
tree. `sources.json` holds digests of the repository's part of these
sources as they were for this bundle, and the pinned versions of Linux,
LLVM, Binaryen and Zig. The Docker build compares them (`node
kernel/prebuilt/sources.mjs`) and stops if any has changed; the build
argument `KW_ALLOW_STALE_KERNEL=1` makes that a warning.

## Rebuilding it

Rebuild after any change the build id covers (a kernel patch or config,
kwemu, the wasm-ld patches) or a change to the data disk template:

```sh
kernel/build.sh kernel && kernel/build.sh smp   # LINUX_REPO=https://github.com/gregkh/linux.git if kernel.org is unreachable
kernel/build.sh datadisk
KW_RELEASE=1 KW_SMP=1 kernel/build.sh base      # vendor/build/bundle/unkernel.wasm with a release base
```

Check it as the image will (.agents/testing.md). Each command should print
`kwtest: 0 failure(s)` or `abitest: 0 failure(s)` and exit 0, and on two CPUs
the boot log says `nr_cpu_ids=2`:

```sh
for n in 1 2; do
  for t in kwtest abitest; do
    node js/cli.ts --cpus $n --initrd base-test --append "console=hvc0 rdinit=/usr/bin/$t" </dev/null
  done
done
```

Also run the image's selection of API tests (the `checks` stage in the
`Dockerfile`) with `UNKERNEL_TEST_KERNEL=vendor/build/bundle/unkernel.wasm`.
Then, in one commit:

1. Copy `vendor/build/bundle/unkernel.wasm` here.
2. Run `node kernel/prebuilt/sources.mjs --write`.
3. Set `KW_BUNDLE_SHA256` in the `Dockerfile` to its SHA-256.
4. Update the table above and the length in the command below.

`rebundle.mjs` refuses a bundle whose SMP patch does not match its kernel.

A bundle from elsewhere (a later upstream release, say) needs no commit:
`docker build --build-arg KW_BUNDLE_URL=URL --build-arg KW_BUNDLE_SHA256=SHA256`.

## Verifying it

Kernel builds are reproducible. The same sources built with the same
toolchain (clang build included) give the same `vmlinux32.wasm`, byte for
byte. After a rebuild with that toolchain from the commit that last changed
this file, this command prints nothing:

```sh
head -c 9787767 kernel/prebuilt/unkernel.wasm | cmp - vendor/build/kernel/vmlinux32.wasm
```

## License

The bundle holds GPL-2.0 software: Linux, kwemu, and BusyBox and the other
programs of the base initramfs. Its corresponding source is this repository
at the commit that last changed the file, with the downloads it pins
(`build.sh`, `tools/env.sh`, `guest/**/pins.sh`).
