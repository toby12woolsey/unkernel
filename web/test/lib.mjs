// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Shared parts of the browser tests: the page's server (the built Nitro
// output by default, the Vite dev server with --dev) and headless Chromium
// driven over the DevTools protocol. No npm dependencies: Node's built-in
// WebSocket and fetch, and Playwright's cached Chromium if there is one
// (--chrome PATH or CHROME= otherwise).
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const args = process.argv.slice(2);
export const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
export const flag = (n) => args.includes(`--${n}`);
export const verbose = flag("verbose");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChrome() {
	const explicit = opt("chrome", process.env.CHROME);
	if (explicit) return explicit;
	const base = path.join(homedir(), ".cache/ms-playwright");
	if (existsSync(base)) {
		for (const d of readdirSync(base).sort().reverse()) {
			for (const rel of ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux64/chrome"]) {
				const p = path.join(base, d, rel);
				if (existsSync(p)) return p;
			}
		}
	}
	return "chromium";
}

/**
 * Start the page's server on `port`: the built output (web/.output, `pnpm
 * build:web`, or the `output` directory), or with `dev` the Vite dev
 * server. `env` adds variables. Resolves once it answers; kill() stops it.
 */
export async function startServer({ port, host, dev = flag("dev"), env = {}, output = path.join(webDir, ".output") }) {
	const entry = path.join(output, "server/index.mjs");
	// A server left on the port would answer below in place of this one.
	const probe = createServer();
	await new Promise((resolve, reject) => probe.once("error", reject).listen(port, "127.0.0.1", resolve));
	await new Promise((r) => probe.close(r));
	let child;
	const stdio = ["ignore", verbose ? "inherit" : "ignore", "inherit"];
	const allEnv = { ...process.env, ...env };
	if (dev) {
		const vite = path.join(webDir, "node_modules/vite/bin/vite.js");
		child = spawn(process.execPath, [vite, "--port", String(port), "--strictPort", ...(host ? ["--host", host] : [])], { cwd: webDir, stdio, env: allEnv });
	} else {
		if (!existsSync(entry)) throw new Error(`${path.relative(process.cwd(), entry)} is missing: run pnpm build:web first (or pass --dev)`);
		child = spawn(process.execPath, [entry], { cwd: webDir, stdio, env: { ...allEnv, PORT: String(port), ...(host ? { NITRO_HOST: host } : {}) } });
	}
	const exited = new Promise((r) => child.once("exit", r));
	const stop = () => child.kill();
	process.once("exit", stop); // also after an uncaught error
	void exited.then(() => process.off("exit", stop));
	const deadline = performance.now() + 30000;
	for (;;) {
		if (child.exitCode !== null || child.signalCode !== null)
			throw new Error("server exited before it was ready: " + (child.signalCode ?? child.exitCode));
		const remaining = Math.ceil(deadline - performance.now());
		if (remaining <= 0) {
			child.kill();
			await Promise.race([exited, sleep(2000)]);
			throw new Error(`the ${dev ? "dev" : "built"} server did not answer on port ${port} within 30 s`);
		}
		try {
			const response = await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(Math.min(remaining, 1000)) });
			await response.body?.cancel();
			if (response.ok) break;
		} catch {}
		await sleep(100);
	}
	return {
		kind: dev ? "vite dev server" : "built Nitro server (web/.output)",
		async kill() { child.kill(); await Promise.race([exited, sleep(2000)]); },
	};
}

/**
 * A page in a fresh headless Chromium (own profile, removed on close()).
 * page.newTab(name) opens another tab in the same browser (same profile);
 * closing the first page ends the browser.
 */
export async function openPage(name, { shots, profile } = {}) {
	const dport = 30000 + Math.floor(Math.random() * 20000);
	profile ??= path.join(tmpdir(), `kw-chrome-${process.pid}-${name}`);
	const chrome = spawn(findChrome(), [
		"--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", `--remote-debugging-port=${dport}`,
		`--user-data-dir=${profile}`, "about:blank",
	], { stdio: ["ignore", "ignore", "pipe"] });
	let failed;
	chrome.once("error", (e) => { failed = e; });
	let target;
	for (let i = 0; i < 100 && !target; i++) {
		await sleep(100);
		if (failed) throw new Error(`cannot start the browser (${failed.message}): set CHROME to a Chromium`);
		try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
	}
	if (!target) { chrome.kill(); throw new Error("chrome did not start"); }
	let page;
	try { page = await attachTarget(target, name, { shots }); }
	catch (e) { chrome.kill(); throw e; }
	page.newTab = async (tabName) => {
		const t = await (await fetch(`http://127.0.0.1:${dport}/json/new?about:blank`, { method: "PUT" })).json();
		const tab = await attachTarget(t, tabName, { shots });
		tab.close = async () => {
			await tab.send("Page.close").catch(() => {});
			try { tab.ws.close(); } catch {}
		};
		return tab;
	};
	page.close = async () => {
		try { page.ws.close(); } catch {}
		chrome.kill();
		await Promise.race([new Promise((r) => chrome.once("exit", r)), sleep(2000)]);
		try { rmSync(profile, { recursive: true, force: true }); } catch {}
	};
	return page;
}

/** A DevTools session on one page target. */
async function attachTarget(target, name, { shots } = {}) {
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
	let id = 0;
	const pending = new Map();
	ws.onclose = () => {
		for (const { reject, method } of pending.values()) reject(new Error("DevTools disconnected during " + method));
		pending.clear();
	};
	const exceptions = [], consoleLines = [], listeners = [];
	ws.onmessage = (m) => {
		const msg = JSON.parse(m.data);
		for (const l of listeners) l(msg);
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject, method } = pending.get(msg.id);
			pending.delete(msg.id);
			if (msg.error) reject(new Error(method + ": " + msg.error.message));
			else resolve(msg);
		}
		if (msg.method === "Runtime.consoleAPICalled") {
			const line = msg.params.args.map((a) => a.value ?? a.description).join(" ");
			consoleLines.push(line);
			if (verbose) console.error(`  [${name} console]`, line);
		}
		if (msg.method === "Runtime.exceptionThrown") {
			const d = msg.params.exceptionDetails;
			exceptions.push(d.exception?.description ?? d.text);
			if (verbose) console.error(`  [${name} exception]`, d.exception?.description ?? d.text);
		}
	};
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		if (ws.readyState !== WebSocket.OPEN) throw new Error("DevTools disconnected before " + method);
		ws.send(JSON.stringify({ id: ++id, method, params }));
		pending.set(id, { resolve, reject, method });
	});
	const evaluate = async (expr) => {
		const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
		if (r.result?.exceptionDetails) throw new Error(`evaluate failed: ${r.result.exceptionDetails.exception?.description ?? expr}`);
		return r.result?.result?.value;
	};
	await send("Runtime.enable");
	await send("Page.enable");
	let n = 0;
	const page = {
		name, ws, send, evaluate, exceptions, consoleLines, on: (fn) => listeners.push(fn),
		assertNoExceptions() {
			if (exceptions.length) throw new Error(`${name}: uncaught page exceptions: ${exceptions.join(" | ")}`);
		},
		async emulate(m, { touch = false, ua } = {}) {
			await send("Emulation.setDeviceMetricsOverride", m);
			await send("Emulation.setTouchEmulationEnabled", touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
			if (touch) await send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
			if (ua) await send("Emulation.setUserAgentOverride", { userAgent: ua });
		},
		// The page's thread on one CPU unless the URL says otherwise: some tests use
		// globalThis.kernel, which worker mode (the page's default) has not.
		async goto(url) {
			const u = new URL(url);
			if (!u.searchParams.has("worker")) u.searchParams.set("worker", "0");
			if (!u.searchParams.has("cpus")) u.searchParams.set("cpus", "1");
			// The page's own desktop theme, which the tests are written against (without a choice the page draws KDE: themes/index.ts).
			if (!u.searchParams.has("desktop")) u.searchParams.set("desktop", "unkernel");
			const response = await send("Page.navigate", { url: u.href });
			if (response.result.errorText) throw new Error("navigation failed: " + response.result.errorText);
			return response;
		},
		async waitFor(expr, what, ms = 90000) {
			const end = performance.now() + ms;
			let v;
			while (performance.now() < end) {
				try { v = await evaluate(expr); } catch (e) { if (ws.readyState !== WebSocket.OPEN) throw e; v = null; }
				if (v) return v;
				await sleep(200);
			}
			// A question the page waits on (ui.ask(): a required one, e.g. the data disk open in another tab, takes only its buttons).
			const asked = await evaluate("document.querySelector('dialog[open]')?.innerText ?? ''").catch(() => "");
			throw new Error(`timeout waiting for ${what}\n  state: ${await evaluate("document.getElementById('app')?.dataset.state")}${asked ? `\n  open dialog: ${asked.replace(/\s+/g, " ")}` : ""}\n  screen:\n${await page.screen()}`);
		},
		screen: () => evaluate("globalThis.KW?.screenText ? KW.screenText().replace(/\\n+$/, '') : (document.body?.innerText ?? '')"),
		state: () => evaluate("document.getElementById('app').dataset.state"),
		async waitScreen(re, what = String(re), ms = 120000) {
			await page.waitFor(`(() => { const s = globalThis.KW?.screenText ? KW.screenText() : ''; return ${re}.test(s); })()`, what, ms);
			return page.screen();
		},
		/** Type into the guest's console. */
		type: (s) => evaluate(`globalThis.kernel ? kernel.sendInput(${JSON.stringify(s)}) : KW.vm.write(${JSON.stringify(s)})`),
		/** Run a shell command; resolves with the text between its markers, its exit code and the time it took. */
		async run(cmd, ms = 120000) {
			const tag = `KW${++n}`;
			const t0 = performance.now();
			await page.type(`clear; echo ${tag}-BEGIN; ${cmd}; echo ${tag}-END-$?\r`);
			const s = await page.waitScreen(new RegExp(`^${tag}-END-\\d+`, "m"), `${tag} (${cmd})`, ms);
			const begin = new RegExp(`^${tag}-BEGIN\\r?$`, "m").exec(s);
			const end = new RegExp(`^${tag}-END-(\\d+)\\r?$`, "m").exec(s);
			if (!begin || !end || end.index <= begin.index) throw new Error(`incomplete command output for ${tag}: ${s}`);
			const out = s.slice(begin.index + begin[0].length, end.index).trim();
			const rc = Number(end[1]);
			return { out, rc, secs: (performance.now() - t0) / 1000 };
		},
		async shot(file) {
			if (!shots) return;
			await sleep(350); // let transitions settle
			// Chromium sometimes answers with an error (no frame yet, e.g. right
			// after an emulation change): try again.
			let r;
			for (let i = 0; i < 5 && !(r = await send("Page.captureScreenshot", { format: "png" }).catch((e) => ({ error: e.message }))).result?.data; i++) await sleep(200);
			if (!r.result?.data) throw new Error(`screenshot ${file} failed: ${JSON.stringify(r.error ?? r)}`);
			const p = path.join(shots, file);
			writeFileSync(p, Buffer.from(r.result.data, "base64"));
			console.log(`  screenshot ${p}`);
		},
		async center(sel) {
			const r = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
			if (!r) throw new Error(`no element ${sel}`);
			return r;
		},
		async tap(sel) {
			const [x, y] = await page.center(sel);
			await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
			await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			await sleep(80);
		},
		/** A quick one-finger drag by dy pixels (positive: finger moves down) from the centre of sel. */
		async swipe(sel, dy, steps = 6) {
			const [x, y] = await page.center(sel);
			await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
			for (let i = 1; i <= steps; i++) {
				await sleep(8);
				await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + (dy * i) / steps }] });
			}
			await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		},
		async click(sel) {
			const [x, y] = await page.center(sel);
			for (const type of ["mousePressed", "mouseReleased"])
				await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
			await sleep(80);
		},
		typeText: (text) => send("Input.insertText", { text }),
		async enter() {
			for (const type of ["keyDown", "keyUp"])
				await send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) });
		},
		/** Replaced by openPage() and newTab(). */
		async close() { try { ws.close(); } catch {} },
	};
	return page;
}

/** The prompt is "~ ⇒ " (each distro's rootfs/etc/profile.d/kw-prompt.sh under guest/distro/), or a plain one ending in :~# or :~$. */
export const PROMPT = /(:~[#$]|⇒)\s*$/m;
