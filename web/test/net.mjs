#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Headless-Chromium test of the guest network in the page (Wisp), via the
// DevTools protocol (no npm dependencies; see lib.mjs). Needs internet access.
//
//   node web/test/net.mjs [--dev] [--chrome path] [--only wisp,nonet,relay]
//        [--big URL] [--site URL] [--verbose]
//
// Runs against the built output (web/.output, `pnpm build:web` first), or
// with --dev against the Vite dev server. The page is opened from
// http://127.0.0.1, an origin the default Wisp server accepts, with
// ?distro=alpine (apk and wget are Alpine's; the default image is debian).
// The console runs as the distro's user, so apk runs through sudo.
//   wisp      the default Wisp server (wss://wisp.unkernel.dev:6680/): DHCP, DNS,
//             sudo apk update + apk add, http and https wget, a large download
//             (throughput), and an unresolvable name failing.
//   nonet     ?wisp=0: the guest boots without a network device, and wget
//             fails fast instead of hanging.
//   relay     (not by default) a KW_WISP_RELAY=1 build: the page's guest reaches the internet
//             (--site) through its own server, as a deployment outside unkernel.dev
//             has to, and a page of another origin cannot use that server's relay.
import { wispBackend } from "../../js/core/net-wisp.ts";
import { PROMPT, opt, openPage, startServer } from "./lib.mjs";

const only = opt("only", "wisp,nonet").split(",");
if (only.some((name) => !["wisp", "nonet", "relay"].includes(name))) throw new Error("--only expects wisp, nonet or relay");
const big = opt("big", "http://cachefly.cachefly.net/50mb.test");
const site = new URL(opt("site", "https://github.com/robots.txt"));

async function withPage(env, fn, query = "") {
	const port = 19000 + Math.floor(Math.random() * 1000);
	const server = await startServer({ port, host: "127.0.0.1", env });
	let page;
	try {
		page = await openPage(`net-${port}`);
		await page.goto(`http://127.0.0.1:${port}/?distro=alpine${query ? `&${query}` : ""}`);
		await page.waitScreen(PROMPT, "shell prompt", 180000);
		await fn({ port, run: page.run, hostLog: async () => page.consoleLines.join("\n") });
		page.assertNoExceptions();
	} finally {
		try { await page?.close(); } finally { await server.kill(); }
	}
}

const results = [];
const check = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};
const attempt = async (name, f) => {
	try { await f(); } catch (e) { check(`${name}: exception`, false, e.stack ?? e.message); }
};

if (only.includes("wisp")) await attempt("wisp", async () => {
	console.log("== Wisp");
	await withPage({}, async ({ run, hostLog }) => {
		let r = await run("ip -4 -o addr show eth0 | awk '{print $4}'; cat /etc/resolv.conf");
		check("dhcp", r.rc === 0 && /10\.0\.2\.15\/24/.test(r.out) && /nameserver 10\.0\.2\.3/.test(r.out), r.out.replace(/\n/g, " | "));
		r = await run("(set -o pipefail && sudo apk update 2>&1 | tail -1)", 300000);
		check("apk update", r.rc === 0 && /OK: \d+ distinct packages/.test(r.out), `${r.out} (${r.secs.toFixed(1)} s)`);
		check("wisp server chosen", /wisp connected: \S+/.test(await hostLog()), (await hostLog()).match(/wisp connected: [^\n]*/)?.[0] ?? "no log line");
		r = await run("(set -o pipefail && sudo apk add tree >/dev/null && tree -L 1 /etc/apk | tail -1)", 300000);
		check("apk add tree", r.rc === 0 && /directories/.test(r.out), `${r.out} (${r.secs.toFixed(1)} s)`);
		r = await run("(set -o pipefail && wget -q -O- http://example.com | grep -o '<title>[^<]*')");
		check("wget http", r.rc === 0 && /Example Domain/.test(r.out), r.out);
		r = await run("(set -o pipefail && wget -q -O- https://example.com | grep -o '<title>[^<]*')");
		check("wget https", r.rc === 0 && /Example Domain/.test(r.out), `${r.out} (${r.secs.toFixed(1)} s)`);
		// Count this response only. The interface already received the apk index.
		// BusyBox ash's pipefail preserves wget's failure even if wc succeeds.
		const url = new URL(big).href.replaceAll("'", "'\\''");
		r = await run(`(set -o pipefail && wget -q -O- '${url}' | wc -c)`, 600000);
		const bytes = Number(r.out);
		check("large download", r.rc === 0 && Number.isSafeInteger(bytes) && bytes > 1e6,
			`wget pipeline exit ${r.rc}; ${(bytes / 1048576).toFixed(1)} MiB in ${r.secs.toFixed(1)} s`);
		r = await run("wget -q -T 10 -O- http://nonexistent.invalid/ 2>&1", 60000);
		check("unresolvable name fails", r.rc === 1 && r.secs < 30, `wget exit ${r.rc}: ${r.out} (${r.secs.toFixed(1)} s)`);
	});
});

if (only.includes("nonet")) await attempt("nonet", async () => {
	console.log("== no network (?wisp=0)");
	await withPage({}, async ({ run }) => {
		const link = await run("test ! -e /sys/class/net/eth0");
		check("no guest eth0", link.rc === 0, link.out);
		const r = await run("wget -q -T 5 -O- http://example.com 2>&1", 60000);
		check("wget fails fast without network", r.rc === 1 && r.secs < 20, `wget exit ${r.rc}: ${r.out} (${r.secs.toFixed(1)} s)`);
	}, "wisp=0");
});

if (only.includes("relay")) await attempt("relay", async () => {
	console.log("== the page's own relay");
	/** How a WebSocket handshake with the relay ends, as a page of `origin`. */
	const handshake = (port, origin) => new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/wisp/`, { headers: { Origin: origin } });
		ws.onopen = () => { ws.close(); resolve("open"); };
		ws.onerror = () => resolve("refused");
	});
	await withPage({}, async ({ port, run, hostLog }) => {
		const r = await run(`wget -T 20 -O /tmp/site '${site.href}' 2>&1 && test -s /tmp/site`, 60000);
		check(`the guest fetches ${site.href}`, r.rc === 0, `${r.out.replace(/\n/g, " | ")} (${r.secs.toFixed(1)} s)`);
		const used = (await hostLog()).match(/wisp connected: (\S+)/)?.[1] ?? "no relay";
		check("through this server's relay", used === `ws://127.0.0.1:${port}/wisp/`, used);
		const inside = await new Promise((resolve) => {
			const relay = wispBackend(`ws://127.0.0.1:${port}/wisp/`, { headers: { Origin: `http://127.0.0.1:${port}` } });
			relay.connect({ host: "127.0.0.1", port }, { onConnect() {}, onData() {}, onEnd() {}, onDrain() {},
				onClose: (err) => { relay.close(); resolve(err?.message ?? "connected"); } });
		});
		check("not to the server's own network", /blocked by the proxy/.test(inside), inside);
		const own = await handshake(port, `http://127.0.0.1:${port}`), other = await handshake(port, "https://other.example");
		check("only its own page may use it", own === "open" && other === "refused", `own page: ${own}; another site: ${other}`);
	});
	// The page's default mode: the worker opens the relay's WebSocket.
	await withPage({}, async ({ run }) => {
		const r = await run(`wget -q -T 20 -O /tmp/site '${site.href}' 2>&1 && test -s /tmp/site`, 60000);
		check(`the guest fetches ${site.href} in worker mode`, r.rc === 0, `${r.out} (${r.secs.toFixed(1)} s)`);
	}, "worker=1");
	await withPage({ KW_WISP_RELAY: "0" }, async ({ port, run }) => {
		const r = await run(`wget -q -T 20 -O /dev/null '${site.href}' 2>&1`, 60000);
		check("KW_WISP_RELAY=0 turns it off", r.rc !== 0 && await handshake(port, `http://127.0.0.1:${port}`) === "refused", r.out);
	});
});

const ok = results.length > 0 && results.every(Boolean);
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
