// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// The page's own relay (web/server/wisp-relay.ts), with the SDK's Wisp client
// on real sockets.
//
//   node --test web/test/wisp-relay.test.ts
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { wispBackend, type WispBackend } from "../../js/core/net-wisp.ts";
import { collect, until } from "../../test/net-helpers.ts";
import { acceptWebSocket } from "../../test/ws-server.ts";
import { WispRelay, isPublicAddress, openSockets, sameOrigin, type RelayOptions } from "../server/wisp-relay.ts";

/** A host on 127.0.0.1 and its port. */
async function host(t: TestContext, onSocket: (s: net.Socket) => void): Promise<number> {
	const open = new Set<net.Socket>(); // ended with the test, so that a failure does not hang it
	const server = net.createServer((s) => { open.add(s); s.on("error", () => {}); s.on("close", () => open.delete(s)); onSocket(s); });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => { for (const s of open) s.destroy(); server.close(); });
	return (server.address() as AddressInfo).port;
}
/** A relay on a WebSocket server, and the SDK's client of it. Loopback is allowed unless `opts` says otherwise. */
async function relay(t: TestContext, opts: RelayOptions = { allowed: () => true }): Promise<{ client: WispBackend; relays: WispRelay[] }> {
	const relays: WispRelay[] = [];
	const http = createHttpServer();
	http.on("upgrade", (req, socket, head) => {
		let r: WispRelay | undefined;
		const ws = acceptWebSocket(req, socket, head, (m) => r?.message(m), () => r?.close());
		relays.push(r = new WispRelay({ send: (d) => ws.send(d), close: () => ws.close(1008), buffered: () => socket.writableLength }, opts));
		socket.on("drain", () => r.drained());
	});
	await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
	const client = wispBackend(`ws://127.0.0.1:${(http.address() as AddressInfo).port}/`);
	t.after(() => { client.close(); http.closeAllConnections(); http.close(); });
	return { client, relays };
}

test("a request and its answer go through, by name", async (t) => {
	const port = await host(t, (s) => s.once("data", (d) => s.end(`got ${d}`)));
	const { client, relays } = await relay(t, { allowed: () => true, resolve: async (name) => { assert.equal(name, "site.test"); return ["127.0.0.1"]; } });
	const c = collect(client, "site.test", port);
	c.h.write(new TextEncoder().encode("GET /"));
	assert.equal(await c.closed, null);
	assert.equal(c.data, "got GET /");
	assert.equal(relays[0]!.streams, 0);
});

test("large transfers arrive whole both ways", async (t) => {
	const size = 24 << 20;
	let up = 0;
	const port = await host(t, (s) => {
		s.on("data", (d) => { up += d.length; if (up === size) s.end(Buffer.alloc(size, 7)); });
	});
	const { client } = await relay(t);
	let down = 0;
	const closed = Promise.withResolvers<Error | null>();
	const c = client.connect({ host: "127.0.0.1", port }, {
		onConnect() {}, onEnd() {}, onDrain() {}, onClose: closed.resolve,
		onData(d) { down += d.length; if (d.some((x) => x !== 7)) closed.reject(new Error("wrong bytes")); },
	});
	for (let sent = 0; sent < size; sent += 1 << 16) c.write(new Uint8Array(1 << 16));
	assert.equal(await closed.promise, null);
	assert.deepEqual([up, down], [size, size]);
});

test("closed by the guest: the host's connection ends", async (t) => {
	const ended = Promise.withResolvers<void>();
	const port = await host(t, (s) => { s.resume(); s.on("close", () => ended.resolve()); });
	const { client, relays } = await relay(t);
	const c = collect(client, "127.0.0.1", port);
	await until(() => relays[0]?.streams === 1);
	c.h.destroy();
	await ended.promise;
	assert.equal(relays[0]!.streams, 0);
});

test("the page gone: its connections end", async (t) => {
	const ended = Promise.withResolvers<void>();
	const port = await host(t, (s) => { s.resume(); s.on("close", () => ended.resolve()); });
	const { client, relays } = await relay(t);
	collect(client, "127.0.0.1", port);
	await until(() => relays[0]?.streams === 1);
	client.close();
	await ended.promise;
	assert.equal(relays[0]!.streams, 0);
});

test("a closed stream's connection ends even when its host does not read", async (t) => {
	const taken = Promise.withResolvers<void>();
	const port = await host(t, (s) => { s.pause(); taken.resolve(); });
	const { client, relays } = await relay(t, { allowed: () => true, lingerMs: 100 });
	const c = collect(client, "127.0.0.1", port);
	for (let i = 0; i < 128; i++) c.h.write(new Uint8Array(1 << 16));
	await taken.promise;
	await until(() => c.h.buffered === 0);
	assert.equal(openSockets(), 1);
	c.h.destroy();
	await until(() => relays[0]!.streams === 0 && openSockets() === 0);
});

test("a refused connection and an unknown name say so", async (t) => {
	const { client } = await relay(t, { allowed: () => true, resolve: async () => { throw Object.assign(new Error("no such name"), { code: "ENOTFOUND" }); } });
	assert.match(String(await collect(client, "127.0.0.1", 1).closed), /connection refused/);
	assert.match(String(await collect(client, "nowhere.test", 80).closed), /host unreachable/);
});

test("addresses that are not public are refused, by number or by name", async (t) => {
	let reached = 0;
	const port = await host(t, () => { reached++; });
	const names: Record<string, string[]> = { "inside.test": ["127.0.0.1"], "metadata.test": ["169.254.169.254"], "private.test": ["10.0.0.5", "192.168.1.1"] };
	const { client } = await relay(t, { resolve: async (name) => names[name] ?? [] });
	for (const h of ["127.0.0.1", "10.1.2.3", ...Object.keys(names), "nothing.test"])
		assert.match(String(await collect(client, h, port).closed), /blocked by the proxy/, h);
	// The system's resolver, with the forms of 127.0.0.1 it takes.
	const system = await relay(t, {});
	for (const h of ["localhost", "2130706433", "0x7f000001", "127.1"])
		assert.match(String(await collect(system.client, h, port).closed), /blocked by the proxy|host unreachable/, h);
	assert.equal(reached, 0);
});

test("mail (port 25) and UDP are refused", async (t) => {
	const { client } = await relay(t);
	assert.match(String(await collect(client, "127.0.0.1", 25).closed), /blocked by the proxy/);
	const err = await new Promise<Error | null>((r) => { client.udp({ host: "127.0.0.1", port: 53 }, { onMessage() {}, onClose: r }); });
	assert.match(String(err), /blocked by the proxy/);
});

test("a page has at most 256 connections", async (t) => {
	const port = await host(t, (s) => s.resume());
	const { client, relays } = await relay(t);
	const all = Array.from({ length: 257 }, () => collect(client, "127.0.0.1", port));
	assert.match(String(await all[256]!.closed), /throttled/);
	assert.equal(relays[0]!.streams, 256);
	for (const c of all) c.h.destroy();
	await until(() => relays[0]!.streams === 0);
});

test("isPublicAddress()", () => {
	for (const a of ["1.1.1.1", "8.8.8.8", "66.33.22.11", "172.32.0.1", "100.128.0.1"]) assert.ok(isPublicAddress(a), a);
	for (const a of ["0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.0.1",
		"198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "::ffff:127.0.0.1", "fd12::1", "2606:4700::1111", "", "host"]) assert.ok(!isPublicAddress(a), a);
});

test("only a page of the same origin may connect", () => {
	const ok = (h: Record<string, string>) => sameOrigin(new Headers(h));
	assert.ok(ok({ origin: "https://page.example", host: "page.example" }));
	assert.ok(ok({ origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" }));
	assert.ok(ok({ origin: "https://page.example", host: "10.0.0.1:8080", "x-forwarded-host": "page.example" }));
	for (const h of [{ host: "page.example" }, { origin: "https://other.example", host: "page.example" }, { origin: "null", host: "page.example" },
		{ origin: "https://page.example.other.example", host: "page.example" }, { origin: "https://page.example:8443", host: "page.example" }] as Record<string, string>[])
		assert.ok(!ok(h), JSON.stringify(h));
});
