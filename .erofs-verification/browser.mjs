// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors

import assert from "node:assert/strict";
import { openPage, startServer } from "../web/test/lib.mjs";

const port = 19482;
const guestPort = 8230;
const origin = `http://127.0.0.1:${port}`;
const server = await startServer({ port });
const page = await openPage("ubuntu-recheck");
const evalCall = (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`);
try {
	await page.emulate({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	await page.goto(`${origin}/?worker=1&cpus=1&data=0&net=1&mem=256&autosuspend=0&display=0`);
	await page.waitFor("KW?.vm && document.getElementById('app').dataset.state === 'running'", "Ubuntu worker");
	const distro = await evalCall(async () => {
		const out = await KW.vm.exec("/bin/sh", ["-c", ". /etc/os-release; printf '%s:%s:' \"$ID\" \"$VERSION_ID\"; uname -m"]);
		return [out.exitCode, out.stdout.trim()];
	});
	assert.deepEqual(distro, [0, "ubuntu:26.04:aarch64"]);
	console.log("PASS headless Ubuntu default and worker boot", distro[1]);

	const checkpoint = await evalCall(async () => {
		const snap = await KW.vm.snapshot({ stop: false });
		return { disks: snap.disks.length, identity: snap.disks[0]?.identity, health: (await KW.vm.exec("/bin/echo", ["alive"])).stdout.trim() };
	});
	assert.equal(checkpoint.disks, 1);
	assert.match(checkpoint.identity, /^distro erofs /);
	assert.equal(checkpoint.health, "alive");
	console.log("PASS worker checkpoint with Ubuntu over HTTP");

	const archive = await evalCall(async () => {
		const result = await KW.vm.exec("/bin/sh", ["-c", "curl --silent --show-error --fail --max-time 30 http://ports.ubuntu.com/ubuntu-ports/dists/resolute/InRelease -o /tmp/ubuntu-release && grep -E '^(Suite|Codename):' /tmp/ubuntu-release"]);
		return [result.exitCode, result.stdout, result.stderr];
	});
	assert.equal(archive[0], 0, archive[2]);
	assert.match(archive[1], /^Codename: resolute$/m);
	console.log("PASS Ubuntu guest reaches the archive through the page");

	const response = "preview check";
	const command = [
		"#!/bin/sh",
		"while IFS= read -r header; do [ \"$header\" = \"$(printf '\\r')\" ] && break; done",
		`printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: ${response.length}\\r\\nConnection: close\\r\\n\\r\\n${response}'`,
	].join("\n");
	const service = await evalCall(async (port, script) => {
		const file = "/tmp/unkernel-preview-smoke";
		const put = await KW.vm.exec("/bin/sh", ["-c", "cat > \"$1\" && chmod 700 \"$1\"", "sh", file], { input: script });
		if (put.exitCode !== 0) throw new Error(put.stderr);
		const process = await KW.vm.spawn("/run/kw-lower/bin/busybox", ["nc", "-lk", "-s", "127.0.0.1", "-p", String(port), "-e", file], { pty: false });
		void new Response(process.stdout).arrayBuffer();
		void new Response(process.stderr).arrayBuffer();
		for (let n = 0; n < 30; n++) {
			try {
				return await (await KW.vm.fetch(`http://localhost:${port}/`)).text();
			} catch {
				await new Promise((r) => setTimeout(r, 100));
			}
		}
		throw new Error("guest preview server did not listen");
	}, guestPort, command);
	assert.equal(service, response);
	assert.equal(await evalCall((port) => KW.preview.open(port), guestPort), true);
	const trust = "#preview button";
	const approve = `[...document.querySelectorAll(${JSON.stringify(trust)})].find(b => b.textContent.trim() === 'Trust and open port ${guestPort}')`;
	await page.waitFor(`!!(${approve})`, "preview approval");
	assert.equal(await page.evaluate("!!document.getElementById('preview-frame')"), false);
	const unapproved = await page.newTab("preview-not-approved");
	try {
		await unapproved.goto(origin + await evalCall((port) => KW.preview.url(port), guestPort));
		await unapproved.waitFor("document.body?.textContent.includes('approve the preview')", "preview refusal");
	} finally {
		await unapproved.close();
	}
	await page.evaluate(`(${approve}).setAttribute('data-test-preview-approve', '')`);
	await page.click("[data-test-preview-approve]");
	await page.waitFor(`document.getElementById('preview-frame')?.contentDocument?.body?.textContent.includes(${JSON.stringify(response)})`, "approved preview");
	console.log("PASS browser preview refuses the request, then renders the guest page after approval");
} finally {
	await page.close();
	await server.kill();
}
