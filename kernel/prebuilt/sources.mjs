// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Unkernel contributors
// Whether kernel/prebuilt/unkernel.wasm was built from this checkout.
//
//   node kernel/prebuilt/sources.mjs --write   record the kernel's sources (after a rebuild)
//   node kernel/prebuilt/sources.mjs           compare them; exit 1 if any changed since
//
// sources.json holds the bundle's SHA-256 and a digest for each source the
// kernel's build id covers (kernel/build.sh kernel_stamps; the patches stand
// for the kernel tree), and the pinned versions of the tools that build it:
// one that miscompiles the kernel leaves the sources as they are. KW_ALLOW_STALE_KERNEL=1 turns a difference into a warning.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "../..");
const SOURCES = ["src", "include", "build.zig", "build.zig.zon", "kernel/patches", "kernel/tools/fake-llvm"];
const record = path.join(here, "sources.json");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** One digest over the paths and contents of a file or of every file in a directory. */
function digest(name) {
	const top = path.join(root, name);
	const files = statSync(top).isDirectory()
		? readdirSync(top, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory() && !e.parentPath.includes("__pycache__")).map((e) => path.relative(root, path.join(e.parentPath, e.name)).replaceAll(path.sep, "/"))
		: [name];
	return sha256(files.sort().map((f) => `${sha256(readFileSync(path.join(root, f)))}  ${f}\n`).join(""));
}

/** The pins of Linux, LLVM, Binaryen (kernel/build.sh) and Zig (kernel/tools/env.sh). */
function tools() {
	const text = ["kernel/build.sh", "kernel/tools/env.sh"].map((f) => readFileSync(path.join(root, f), "utf8")).join("\n");
	return Object.fromEntries(["LINUX_BASE", "LLVM_COMMIT", "BINARYEN_VERSION", "ZIG_VERSION"].map((name) => {
		const m = new RegExp(`^${name}=(\\S+)$`, "m").exec(text);
		if (!m) throw new Error(`no ${name} in kernel/build.sh or kernel/tools/env.sh`);
		return [name, m[1]];
	}));
}

const now = { bundle: sha256(readFileSync(path.join(here, "unkernel.wasm"))), sources: Object.fromEntries(SOURCES.map((s) => [s, digest(s)])), tools: tools() };
if (process.argv[2] === "--write") {
	writeFileSync(record, `${JSON.stringify(now, null, 2)}\n`);
} else {
	const then = JSON.parse(readFileSync(record, "utf8"));
	const changed = SOURCES.filter((s) => then.sources[s] !== now.sources[s]);
	for (const [name, value] of Object.entries(now.tools)) if (then.tools?.[name] !== value) changed.push(`${name} (${then.tools?.[name]} to ${value})`);
	if (then.bundle !== now.bundle) changed.unshift("unkernel.wasm (sources.json is another bundle's)");
	if (changed.length) {
		const stale = process.env.KW_ALLOW_STALE_KERNEL === "1";
		console.error(`${stale ? "warning: " : ""}kernel/prebuilt/unkernel.wasm is not built from this checkout; changed: ${changed.join(", ")}.\n`
			+ "Rebuild it (kernel/prebuilt/README.md), or set KW_ALLOW_STALE_KERNEL=1 to use it as it is.");
		if (!stale) process.exitCode = 1;
	} else console.log("kernel/prebuilt/unkernel.wasm matches the kernel's sources");
}
