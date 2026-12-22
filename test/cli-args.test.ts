// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// The CLI's option check (js/node/cli-args.ts): no kernel is needed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { argsProblem } from "../js/node/cli-args.ts";
import { TAILSCALE_FLAGS } from "../js/node/tailscale-args.ts";

const cli = fileURLToPath(new URL("../js/cli.ts", import.meta.url));
const run = (...args: string[]) => new Promise<{ code: unknown; stderr: string }>((resolve) => {
	execFile(process.execPath, [cli, ...args], { timeout: 60_000 }, (e, _stdout, stderr) => resolve({ code: e ? e.code : 0, stderr }));
});

test("argsProblem() takes every form the usage lists", () => {
	for (const args of [
		[], ["kernel.wasm"], ["kernel.wasm", "--cpus", "2"], ["--append", "--not-an-option"], ["--input", ""],
		["--zram", "--mem", "512"], ["--zram=64"], ["--display=640x480@96"], ["--worker=shared"], ["--camera=h264"],
		["--disk", "a.img", "--disk", "b.img:ro"], ["--mount", ".:/work", "--forward", "8000:80"],
	]) assert.equal(argsProblem(args), null, args.join(" "));
});

test("argsProblem() names what the CLI would have ignored", () => {
	assert.equal(argsProblem(["--smp", "2"]), "unknown option --smp");
	assert.equal(argsProblem(["--no-net", "--cpu", "2"]), "unknown option --cpu");
	assert.equal(argsProblem(["--cpus=2"]), "--cpus takes its value as the next argument: --cpus 2");
	assert.equal(argsProblem(["--no-jit", "--cpus"]), "--cpus needs a value");
	for (const bad of ["abc", "", "-1", "--no-net"])
		assert.equal(argsProblem(["--timeout", bad]), `--timeout takes a number, not ${JSON.stringify(bad)}`);
	assert.equal(argsProblem(["--no-jit=1"]), "--no-jit takes no value");
	assert.equal(argsProblem(["--no-jit", "kernel.wasm"]), 'unexpected argument "kernel.wasm"');
});

test("argsProblem() knows every option the CLI reads or documents", () => {
	const src = readFileSync(cli, "utf8");
	const at = src.indexOf("const USAGE"), synopsis = src.slice(at, src.indexOf("\n\n", at));
	const read = [...src.matchAll(/\b(?:opt|flag)\("([a-z0-9-]+)"/g)].map((m) => m[1]!);
	const documented = [...synopsis.matchAll(/--([a-z][a-z0-9-]*)/g)].map((m) => m[1]!);
	assert.ok(read.length > 30 && documented.length > 40, `${read.length} read, ${documented.length} documented`);
	for (const name of new Set([...read, ...documented, ...TAILSCALE_FLAGS]))
		assert.doesNotMatch(argsProblem([`--${name}`, "1"]) ?? "", /unknown option/, name);
});

test("the CLI refuses an unknown option instead of ignoring it", async () => {
	// A kernel that does not exist: without the check, the error would be about that.
	const r = await run("--smp", "2", "--kernel", "/nonexistent/kernel.wasm");
	assert.equal(r.code, 1);
	assert.match(r.stderr, /unknown option --smp \(--help lists the options\)/);
});
