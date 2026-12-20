// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors

import assert from "node:assert/strict";
import { openPage, startServer } from "../web/test/lib.mjs";

const port = 19482;
const guestPort = 8230;
const origin = `http://127.0.0.1:${port}`;
const server = await startServer({ port });
let page;
const evalCall = (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`);
try {
	page = await openPage("ubuntu-recheck");
	await page.emulate({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	await page.goto(`${origin}/?worker=1&cpus=1&data=0&net=1&mem=256&autosuspend=0&display=0`);
	await page.waitFor("KW?.vm && document.getElementById('app').dataset.state === 'running'", "Ubuntu worker");
	assert.ok(["shared", "messages"].includes(await page.evaluate("KW.vm.transport")), "Ubuntu must run in a worker");
	const distro = await evalCall(async () => {
		const out = await KW.vm.exec("/bin/sh", ["-c", ". /etc/os-release; printf '%s:%s:' \"$ID\" \"$VERSION_ID\"; uname -m"]);
		return [out.exitCode, out.stdout.trim()];
	});
	assert.deepEqual(distro, [0, "ubuntu:26.04:aarch64"]);
	console.log("PASS headless Ubuntu default and worker boot", distro[1]);

	const checkpoint = await evalCall(async () => {
		const snap = await KW.vm.snapshot({ stop: false });
		return { disks: snap.disks.length, identity: snap.disks[0]?.identity, stamp: snap.disks[0]?.stamp, digest: snap.disks[0]?.contentDigest ?? null,
			health: (await KW.vm.exec("/bin/echo", ["alive"])).stdout.trim() };
	});
	assert.equal(checkpoint.disks, 1);
	assert.match(checkpoint.identity, /^distro erofs /);
	// The page names the image by its SHA-256, so sealing reads none of it.
	assert.match(checkpoint.stamp, /^sha256=[0-9a-f]{64}$/);
	assert.equal(checkpoint.digest, null);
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
		unapproved.assertNoExceptions();
	} finally {
		await unapproved.close();
	}
	await page.evaluate(`(${approve}).setAttribute('data-test-preview-approve', '')`);
	await page.click("[data-test-preview-approve]");
	await page.waitFor(`document.getElementById('preview-frame')?.contentDocument?.body?.textContent.includes(${JSON.stringify(response)})`, "approved preview");
	console.log("PASS browser preview refuses the request, then renders the guest page after approval");

	await page.click("#dock-launcher");
	await page.waitFor(`!!document.querySelector('#launcher [data-folder="linux"]')`, "Linux apps folder");
	await page.click('#launcher [data-folder="linux"]');
	await page.waitFor(`!!document.querySelector('#launcher [data-app="htop"]')`, "Ubuntu htop tile");
	const htop = await evalCall(() => {
		const tile = document.querySelector('#launcher [data-app="htop"]');
		return { disabled: tile.getAttribute("aria-disabled"), title: tile.title };
	});
	assert.equal(htop.disabled, "false");
	assert.match(htop.title, /^Installs: htop$/m);
	console.log("PASS Ubuntu launcher offers htop through APT");

	page.assertNoExceptions();
	await page.close();
	page = await openPage("ubuntu-opfs");
	const opfsUrl = `${origin}/?distro=ubuntu&worker=1&cpus=2&mem=512&datastore=opfs&autosuspend=0&display=0`;
	await page.emulate({ width: 440, height: 874, deviceScaleFactor: 3, mobile: true }, { touch: true });
	for (const seeded of [true, false]) {
		await page.goto(opfsUrl);
		await page.waitFor("KW?.vm && document.getElementById('app').dataset.state === 'running'", "Ubuntu SMP worker with data disk");
		const disk = await evalCall(() => KW.vm.disks.find((d) => d.kind === "data"));
		assert.equal(disk?.persistent, true);
		assert.equal(disk.backend, "opfs");
		assert.equal(disk.seeded, seeded);
		const io = await evalCall((seeded) => KW.vm.exec("/bin/sh", ["-c", [
			"set -e",
			"test \"$(grep -c '^processor' /proc/cpuinfo)\" -eq 2",
			"grep -q '^/dev/wdb /data ext4 ' /proc/mounts",
			// Sector 4104 is the 4 KiB allocation bitmap of the first ext4 block group.
			"dd if=/dev/wdb of=/tmp/kw-bitmap bs=4096 skip=513 count=1 status=none",
			'test "$(stat -c %s /tmp/kw-bitmap)" = 4096',
			seeded ? "echo opfs-kept > /data/verify-wdb.txt" : "cat /data/verify-wdb.txt",
			"dmesg > /tmp/kw-dmesg",
			"if grep -Ei 'I/O error.*wdb|EXT4-fs error.*wdb' /tmp/kw-dmesg; then exit 1; else test $? -eq 1; fi",
		].join("\n")], { user: "root", signal: AbortSignal.timeout(30000) }), seeded);
		assert.equal(io.exitCode, 0, io.stderr + io.stdout);
		if (seeded) assert.equal(await page.evaluate("KW.vm.sync({ timeout: 15000 })"), true);
		else assert.equal(io.stdout.trim(), "opfs-kept");
	}
	page.assertNoExceptions();
	console.log("PASS Ubuntu SMP reads the OPFS data disk and keeps a file across reload");
} finally {
	try { await page?.close(); } finally { await server.kill(); }
}
