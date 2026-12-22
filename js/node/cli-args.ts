// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// The CLI's options, checked before anything is loaded. js/cli.ts looks its
// options up by name, so one it does not know would do nothing: a mistyped
// --cpus would boot one CPU and exit 0.

/** Options whose value is the next argument. */
const WITH_VALUE = new Set([
	"kernel", "distro", "initrd", "append", "user", "mem", "code-cache", "timeout", "input", "input-delay", "size",
	"profile", "profile-hz", "profile-insns", "profile-root", "disk", "data", "data-template",
	"net-wisp", "net-mtu", "tailscale-authkey", "tailscale-state", "tailscale-login-server",
	"tailscale-hostname", "tailscale-exit-node", "sound-wav", "sound-in-wav", "cpus", "mount",
	"forward", "restore",
]);
/** Those whose value is a number: the CLI would read any other as NaN (no timeout, say). */
const NUMBERS = new Set(["mem", "code-cache", "timeout", "input-delay", "profile-hz", "profile-insns", "net-mtu", "cpus"]);
/** Options without a value. */
const FLAGS = new Set([
	"aslr", "stats", "snapshot", "no-net", "no-jit", "gpu", "tailscale", "tailscale-accept-routes",
	"tailscale-rewrite", "sound", "sound-in", "no-vsock", "shm", "serial", "bluetooth", "usb", "wasi",
]);
/** Options with an optional value, given as --name=value. */
const WITH_OPTIONAL_VALUE = new Set(["zram", "zswap", "display", "worker", "camera"]);

/** What is wrong with these arguments (the first problem), or null. The first one may be the kernel's path. */
export function argsProblem(args: readonly string[]): string | null {
	for (let i = args[0] !== undefined && !args[0].startsWith("--") ? 1 : 0; i < args.length; i++) {
		const arg = args[i]!;
		const m = /^--([^=]+)(=.*)?$/s.exec(arg);
		if (!m) return `unexpected argument ${JSON.stringify(arg)}`;
		const name = m[1]!, value = m[2];
		if (WITH_VALUE.has(name)) {
			if (value !== undefined) return `--${name} takes its value as the next argument: --${name} ${value.slice(1) || "VALUE"}`;
			const next = args[++i];
			if (next === undefined) return `--${name} needs a value`;
			if (NUMBERS.has(name) && !(next.trim() !== "" && Number(next) >= 0)) return `--${name} takes a number, not ${JSON.stringify(next)}`;
		} else if (FLAGS.has(name)) {
			if (value !== undefined) return `--${name} takes no value`;
		} else if (!WITH_OPTIONAL_VALUE.has(name)) return `unknown option --${name}`;
	}
	return null;
}
