// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// The page's own Wisp v1 relay (js/core/net-wisp.ts has the protocol): the
// guest's TCP connections, opened from this server. wisp.ts serves it.
//
// It reaches public IPv4 addresses only, checked after the name is resolved
// and on the address connected to, so a guest cannot reach this host, its
// private network or a cloud's metadata service. No SMTP (port 25), no UDP.
import dns from "node:dns";
import net from "node:net";

const CONNECT = 0x01, DATA = 0x02, CONTINUE = 0x03, CLOSE = 0x04;
const TYPE_TCP = 0x01;
/** Close reasons. */
const DONE = 0x02, NETWORK_ERROR = 0x03, INVALID = 0x41, UNREACHABLE = 0x42, TIMED_OUT = 0x43, REFUSED = 0x44, BLOCKED = 0x48, THROTTLED = 0x49;

/** Packets a stream may send before it waits for CONTINUE. */
const CREDIT = 128;
const MAX_STREAMS = 256;
/** Streams of every page together. */
const MAX_SOCKETS = 2048;
const MAX_MESSAGE = 1 << 20;
const CONNECT_TIMEOUT_MS = 20000;
/** Bytes waiting for a page past which its sockets are not read. */
const DOWN_HIGH = 4 << 20;
/** Bytes waiting for a host past which its stream gets no CONTINUE, and past which it is closed. */
const UP_HIGH = 1 << 20, UP_MAX = 16 << 20;
/** How long a closed stream may still send what the page wrote before. */
const LINGER_MS = 10000;
const BLOCKED_PORTS = new Set([25]);

const reserved = new net.BlockList();
for (const [address, bits] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
	["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
	["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) reserved.addSubnet(address, bits, "ipv4");

/** Whether an address is a public IPv4 one. */
export const isPublicAddress = (address: string): boolean => net.isIPv4(address) && !reserved.check(address, "ipv4");

/** Whether a handshake comes from a page of this server (browsers set Origin; a page elsewhere cannot use the relay). */
export function sameOrigin(headers: Headers): boolean {
	const origin = headers.get("origin");
	if (!origin) return false;
	let host: string;
	try { host = new URL(origin).host; } catch { return false; }
	return !!host && (host === headers.get("host") || host === headers.get("x-forwarded-host"));
}

/** The page's end of the WebSocket. */
export interface RelayPeer {
	send(data: Uint8Array): void;
	close(): void;
	/** Bytes not sent yet. */
	buffered(): number;
}

export interface RelayOptions {
	/** Whether a resolved address may be connected to (default: isPublicAddress). */
	allowed?: (address: string) => boolean;
	resolve?: (host: string) => Promise<string[]>;
	/** Default: LINGER_MS. */
	lingerMs?: number;
}

class BlockedError extends Error {}

const resolve4 = async (host: string) => (await dns.promises.lookup(host, { family: 4, all: true })).map((a) => a.address);

function closeReason(err: (Error & { code?: string }) | null): number {
	if (!err) return DONE;
	if (err instanceof BlockedError) return BLOCKED;
	switch (err.code) {
	case "ECONNREFUSED": return REFUSED;
	case "ETIMEDOUT": return TIMED_OUT;
	case "ENOTFOUND": case "EAI_AGAIN": case "EHOSTUNREACH": case "ENETUNREACH": return UNREACHABLE;
	default: return NETWORK_ERROR;
	}
}

interface Stream {
	socket: net.Socket;
	/** DATA packets taken since the last CONTINUE. */
	taken: number;
}

let sockets = 0;
/** Connections open for every page together. */
export const openSockets = (): number => sockets;

/** One page's streams. */
export class WispRelay {
	#peer: RelayPeer;
	#allowed: (address: string) => boolean;
	#resolve: (host: string) => Promise<string[]>;
	#lingerMs: number;
	#streams = new Map<number, Stream>();
	#paused = new Set<net.Socket>();

	constructor(peer: RelayPeer, opts: RelayOptions = {}) {
		this.#peer = peer;
		this.#allowed = opts.allowed ?? isPublicAddress;
		this.#resolve = opts.resolve ?? resolve4;
		this.#lingerMs = opts.lingerMs ?? LINGER_MS;
		this.#continue(0);
	}

	get streams(): number { return this.#streams.size; }

	/** A message from the page. */
	message(m: Uint8Array): void {
		if (m.length < 5 || m.length > MAX_MESSAGE) { this.close(); this.#peer.close(); return; }
		const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
		const id = dv.getUint32(1, true);
		switch (m[0]) {
		case CONNECT:
			if (m.length < 9 || !id || this.#streams.has(id)) this.#closed(id, INVALID);
			else if (m[5] !== TYPE_TCP) this.#closed(id, BLOCKED);
			else this.#connect(id, new TextDecoder().decode(m.subarray(8)), dv.getUint16(6, true));
			break;
		case DATA: this.#data(id, m.subarray(5)); break;
		case CLOSE: this.#drop(id); break;
		}
	}

	/** The page took what waited for it. */
	drained(): void {
		if (this.#peer.buffered() > DOWN_HIGH) return;
		for (const s of this.#paused) s.resume();
		this.#paused.clear();
	}

	/** The page is gone. */
	close(): void {
		for (const id of [...this.#streams.keys()]) this.#drop(id);
	}

	#connect(id: number, host: string, port: number): void {
		if (this.#streams.size >= MAX_STREAMS || sockets >= MAX_SOCKETS) return this.#closed(id, THROTTLED);
		// A literal address is not looked up, so it is checked here; every other form goes through `lookup`.
		if (!port || BLOCKED_PORTS.has(port) || (net.isIP(host) && !this.#allowed(host))) return this.#closed(id, BLOCKED);
		if (!/^[\w.-]{1,253}$/.test(host)) return this.#closed(id, INVALID);
		const socket = net.connect({
			host, port, family: 4, autoSelectFamily: false, noDelay: true, keepAlive: true, keepAliveInitialDelay: 60000,
			lookup: (name, _opts, done) => {
				this.#resolve(name).then((all) => {
					const address = all.find(this.#allowed);
					if (address) done(null, address, 4);
					else done(new BlockedError(`${name} has no public address`), "", 4);
				}, (e: NodeJS.ErrnoException) => done(e, "", 4));
			},
		});
		sockets++;
		const stream: Stream = { socket, taken: 0 };
		this.#streams.set(id, stream);
		const timer = setTimeout(() => socket.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" })), CONNECT_TIMEOUT_MS);
		socket.on("connect", () => clearTimeout(timer));
		socket.on("data", (b: Buffer) => {
			this.#send(DATA, id, b);
			if (this.#peer.buffered() > DOWN_HIGH) { socket.pause(); this.#paused.add(socket); }
		});
		socket.on("drain", () => this.#credit(id, stream));
		socket.on("error", () => {}); // "close" follows
		socket.on("close", () => {
			clearTimeout(timer);
			sockets--;
			this.#paused.delete(socket);
			if (this.#streams.get(id) !== stream) return; // the page closed it
			this.#streams.delete(id);
			this.#closed(id, closeReason(socket.errored));
		});
	}

	#data(id: number, data: Uint8Array): void {
		const stream = this.#streams.get(id);
		if (!stream) return;
		stream.taken++;
		stream.socket.write(data);
		if (stream.socket.writableLength > UP_MAX) { this.#drop(id); this.#closed(id, THROTTLED); } // a page that ignores its credit
		else this.#credit(id, stream);
	}

	/** Let a stream send on once half its credit is used and its host keeps up. */
	#credit(id: number, stream: Stream): void {
		if (stream.taken < CREDIT / 2 || stream.socket.writableLength > UP_HIGH || this.#streams.get(id) !== stream) return;
		stream.taken = 0;
		this.#continue(id);
	}

	#drop(id: number): void {
		const stream = this.#streams.get(id);
		if (!stream) return;
		this.#streams.delete(id);
		const { socket } = stream;
		if (socket.connecting) { socket.destroy(); return; }
		// What the page sent before it closed still goes out; what the host sends is dropped.
		this.#paused.delete(socket);
		socket.removeAllListeners("data").resume();
		const timer = setTimeout(() => socket.destroy(), this.#lingerMs);
		socket.once("close", () => clearTimeout(timer));
		socket.destroySoon();
	}

	#continue(id: number): void {
		const n = new Uint8Array(4);
		new DataView(n.buffer).setUint32(0, CREDIT, true);
		this.#send(CONTINUE, id, n);
	}
	#closed(id: number, reason: number): void { this.#send(CLOSE, id, Uint8Array.of(reason)); }
	#send(type: number, id: number, payload: Uint8Array): void {
		const p = new Uint8Array(5 + payload.length);
		p[0] = type;
		new DataView(p.buffer).setUint32(1, id, true);
		p.set(payload, 5);
		this.#peer.send(p);
	}
}
