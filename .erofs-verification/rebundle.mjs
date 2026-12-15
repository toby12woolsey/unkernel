// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors

// Keep the verified release kernels, boot settings and disk template. The
// terminal replay protocol lives in kwtty, so its guest must match the page.
import { readFileSync, writeFileSync } from "node:fs";
import { applyKernelPatch, kernelPatchInfo } from "../js/core/kpatch.ts";
import { bundle, CMDLINE_SECTION, DATADISK_SECTION, SMP_PATCH_SECTION } from "../kernel/tools/bundle.mjs";

const [input, initrd, output] = process.argv.slice(2);
const bytes = readFileSync(input);
const module = await WebAssembly.compile(bytes);
function section(name) {
	const parts = WebAssembly.Module.customSections(module, name);
	if (parts.length !== 1) throw new Error(`Expected one ${name} in the release bundle`);
	return Buffer.from(parts[0]);
}
const smpPatch = section(SMP_PATCH_SECTION);
const up = bytes.subarray(0, kernelPatchInfo(smpPatch).baseLength);
const smp = Buffer.from(await applyKernelPatch(up, smpPatch));
const result = bundle(up, readFileSync(initrd), {
	cmdline: section(CMDLINE_SECTION).toString(), datadisk: section(DATADISK_SECTION),
	gzip: false, smp, smpPatch,
});
if (!result.smpPatchReused) throw new Error("Release kernel hashes changed");
writeFileSync(output, result.bytes);
