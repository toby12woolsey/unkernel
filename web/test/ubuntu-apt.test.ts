// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors

import assert from "node:assert/strict";
import test from "node:test";
import { ubuntuApt } from "../server/ubuntu-apt.ts";

const url = "https://unkernel.example/_ubuntu-apt/ports/ubuntu-ports/pool/main/a/archive.deb";

test("the archive deadline bounds headers and lets the package keep streaming", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(AbortSignal, "timeout", (ms: number) => {
		const timeout = new AbortController();
		setTimeout(() => timeout.abort(), ms);
		return timeout.signal;
	});
	const client = new AbortController();
	let stream!: ReadableStreamDefaultController<Uint8Array>;
	t.mock.method(globalThis, "fetch", async (_url: URL, { signal }: RequestInit) =>
		new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				stream = controller;
				signal?.addEventListener("abort", () => stream.error(signal.reason), { once: true });
			},
		})));
	const response = await ubuntuApt(new Request(url, { signal: client.signal }));
	assert.equal(response.status, 200);
	const body = response.body!.getReader();
	stream.enqueue(Uint8Array.of(1));
	assert.deepEqual((await body.read()).value, Uint8Array.of(1));
	t.mock.timers.tick(60_000);
	stream.enqueue(Uint8Array.of(2));
	assert.deepEqual((await body.read()).value, Uint8Array.of(2));
	client.abort();
	await assert.rejects(body.read(), { name: "AbortError" });
});

test("an archive that never sends headers fails the request", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(globalThis, "fetch", (_url: URL, { signal }: RequestInit) =>
		new Promise<Response>((_, reject) => {
			signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
		}));
	const pending = ubuntuApt(new Request(url));
	t.mock.timers.tick(60_000);
	assert.equal((await pending).status, 502);
});
