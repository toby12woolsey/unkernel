// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors

// Keep a bundle's kernels, boot settings and disk template, and give it this
// checkout's base initramfs: kwtty (terminal replay) and the other guest
// programs must match the page. The Dockerfile's bundle is
// kernel/prebuilt/unkernel.wasm (kernel/prebuilt/README.md) or KW_BUNDLE_URL.
import { readFileSync, writeFileSync } from "node:fs";
import { applyKernelPatch, kernelPatchInfo } from "../js/core/kpatch.ts";
import { bundle, CMDLINE_SECTION, DATADISK_SECTION, SMP_PATCH_SECTION } from "../kernel/tools/bundle.mjs";

const [input, initrd, output] = process.argv.slice(2);
const bytes = readFileSync(input);
const module = await WebAssembly.compile(bytes);
function section(name) {
	const parts = WebAssembly.Module.customSections(module, name);
	if (parts.length !== 1) throw new Error(`Expected one ${name} in the kernel bundle`);
	return Buffer.from(parts[0]);
}
const smpPatch = section(SMP_PATCH_SECTION);
const up = bytes.subarray(0, kernelPatchInfo(smpPatch).baseLength);
const smp = Buffer.from(await applyKernelPatch(up, smpPatch));
const result = bundle(up, readFileSync(initrd), {
	cmdline: section(CMDLINE_SECTION).toString(), datadisk: section(DATADISK_SECTION),
	gzip: false, smp, smpPatch,
});
if (!result.smpPatchReused) throw new Error("The bundle's SMP patch does not match its kernel");
writeFileSync(output, result.bytes);
