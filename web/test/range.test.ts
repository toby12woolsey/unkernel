// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// How a distro image is answered (server/range.ts): ranges, validators, names.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { distroReply, imageFile, IMMUTABLE } from "../server/range.ts";

const dir = mkdtempSync(path.join(tmpdir(), "unkernel-range-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const NAME = "ubuntu-0123456789abcdef.erofs", SIZE = 1000, ETAG = `"0123456789abcdef-${SIZE.toString(16)}"`;
const file = path.join(dir, NAME);
writeFileSync(file, new Uint8Array(SIZE));

const ask = (headers: Record<string, string> = {}, method = "GET") => distroReply(file, NAME, method, (n) => headers[n]);
const part = (r: ReturnType<typeof ask>) => typeof r.body === "object" ? [r.status, r.body.start, r.body.end, r.headers["content-length"], r.headers["content-range"]] : [r.status, r.body];
const whole = [200, 0, 999, "1000", undefined];

test("a range is answered with those bytes", () => {
	assert.deepEqual(part(ask()), whole);
	assert.deepEqual(part(ask({ range: "bytes=0-255" })), [206, 0, 255, "256", "bytes 0-255/1000"]);
	assert.deepEqual(part(ask({ range: "bytes=900-" })), [206, 900, 999, "100", "bytes 900-999/1000"]);
	assert.deepEqual(part(ask({ range: "bytes=900-5000" })), [206, 900, 999, "100", "bytes 900-999/1000"]);
	assert.deepEqual(part(ask({ range: "bytes=-10" })), [206, 990, 999, "10", "bytes 990-999/1000"]);
	assert.deepEqual(part(ask({ range: "bytes=-5000" })), [206, 0, 999, "1000", "bytes 0-999/1000"]);
	assert.deepEqual(part(ask({ range: "bytes=999-999" })), [206, 999, 999, "1", "bytes 999-999/1000"]);
});

test("a range past the end is refused with the image's size", () => {
	for (const range of ["bytes=1000-", "bytes=1000-1001", "bytes=-0"]) {
		const r = ask({ range });
		assert.equal(r.status, 416, range);
		assert.equal(r.headers["content-range"], "bytes */1000");
		assert.equal(r.headers["cache-control"], "no-store");
	}
});

test("a malformed or multi-range header gets the whole image", () => {
	for (const range of ["bytes=10-5", "bytes=-", "bytes=a-b", "bytes=0-1,5-6", "items=0-1", "bytes 0-1"])
		assert.deepEqual(part(ask({ range })), whole, range);
});

test("HEAD ignores Range (RFC 9110 14.2) and sends no body", () => {
	const r = ask({ range: "bytes=0-9" }, "HEAD");
	assert.deepEqual([r.status, r.headers["content-length"], r.headers["content-range"], r.body], [200, "1000", undefined, undefined]);
});

test("validators: If-None-Match before Range, If-Range, one ETag for 200 and 206", () => {
	assert.equal(ask().headers.etag, ETAG);
	assert.equal(ask({ range: "bytes=0-9" }).headers.etag, ETAG);
	for (const v of [ETAG, `W/${ETAG}`, `"other", ${ETAG}`, "*"])
		assert.equal(ask({ "if-none-match": v, range: "bytes=0-9" }).status, 304, v);
	assert.equal(ask({ "if-none-match": '"other"', range: "bytes=0-9" }).status, 206);
	assert.equal(ask({ "if-range": ETAG, range: "bytes=0-9" }).status, 206);
	assert.deepEqual(part(ask({ "if-range": '"other"', range: "bytes=0-9" })), whole);
	assert.equal(ask().headers["cache-control"], IMMUTABLE);
});

test("only image names inside the directory are served", () => {
	assert.equal(imageFile(dir, NAME), file);
	for (const name of ["../secret.erofs", "a/b.erofs", "ubuntu.erofs/..", ".erofs", "ubuntu.json", "Ubuntu.erofs", ""])
		assert.equal(imageFile(dir, name), null, name);
	assert.equal(distroReply(path.join(dir, "debian.erofs"), "debian.erofs", "GET", () => null).status, 404);
	const post = ask({}, "POST");
	assert.deepEqual([post.status, post.headers.allow], [405, "GET, HEAD"]);
});
