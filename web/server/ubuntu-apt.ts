// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors

import { defineHandler } from "nitro";

const archives: Readonly<Record<string, string>> = Object.freeze({
	archive: "https://archive.ubuntu.com/ubuntu/",
	security: "https://security.ubuntu.com/ubuntu/",
	ports: "https://ports.ubuntu.com/ubuntu-ports/",
});
const requestHeaders = ["if-modified-since", "if-none-match", "if-range", "range"];
const responseHeaders = ["accept-ranges", "cache-control", "content-length", "content-range", "content-type", "etag", "last-modified"];

/** Public, signed APT indexes and packages from fixed Ubuntu archives. */
export async function ubuntuApt(request: Request, url = new URL(request.url)): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD")
		return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
	const match = /^\/_ubuntu-apt\/(archive|security|ports)\/(ubuntu|ubuntu-ports)\/(dists|pool)\/(.+)$/.exec(url.pathname);
	if (!match) return new Response(null, { status: 404 });
	if ((match[1] === "ports") !== (match[2] === "ubuntu-ports")) return new Response(null, { status: 404 });
	let parts: string[];
	try { parts = match[4]!.split("/").map(decodeURIComponent); }
	catch { return new Response(null, { status: 400 }); }
	if (parts.some((p) => p === "." || p === ".." || !/^[\w.+~:-]+$/.test(p)))
		return new Response(null, { status: 400 });
	const upstream = new URL(`${match[3]}/${parts.map(encodeURIComponent).join("/")}`, archives[match[1]!]!);
	const headers = new Headers({ "accept-encoding": "identity" });
	for (const name of requestHeaders) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(), 60000);
	try {
		const result = await fetch(upstream, { method: request.method, headers, redirect: "error", signal: AbortSignal.any([request.signal, deadline.signal]) });
		const out = new Headers();
		for (const name of responseHeaders) {
			const value = result.headers.get(name);
			if (value !== null) out.set(name, value);
		}
		if (result.headers.has("content-encoding")) out.delete("content-length");
		return new Response(result.body, { status: result.status, headers: out });
	} catch {
		return new Response(null, { status: 502 });
	} finally {
		// Package bodies can take longer than the wait for response headers.
		clearTimeout(timer);
	}
}

export default defineHandler((event) => ubuntuApt(event.req, event.url));
