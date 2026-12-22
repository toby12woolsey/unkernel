// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Unkernel contributors
// A node:test reporter for CI: a skipped test fails the run unless its
// reason is expected. The suites skip what the kernel or image under test
// does not have, so one that lost its SMP kernel or a driver would pass.
//
//   UNKERNEL_SKIPS_OK='regex' node --test --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./test/skips.mjs --test-reporter-destination=stdout FILES
//
// UNKERNEL_SKIPS_OK is matched against "name # reason" (unset: no skip is
// expected). A file in which no test ran fails the run too, such as one
// where --test-name-pattern matches nothing: node:test passes those.
import path from "node:path";

const allowed = process.env.UNKERNEL_SKIPS_OK ? new RegExp(process.env.UNKERNEL_SKIPS_OK) : null;

export default async function* skips(source) {
	let ran = 0, expected = 0;
	const unexpected = [];
	for await (const { type, data } of source) {
		if (type !== "test:pass" && type !== "test:fail") continue;
		if (data.skip === undefined || data.skip === false) {
			// node:test reports a file without a test of its own as one test, named after the file.
			if (type === "test:pass" && data.nesting === 0 && data.file && path.resolve(data.name) === data.file) unexpected.push(`no test ran in ${data.name}`);
			else if (data.details?.type !== "suite") ran++;
			continue;
		}
		const line = `${data.name} # ${data.skip === true || data.skip === "" ? "no reason" : data.skip}`;
		if (allowed?.test(line)) expected++;
		else unexpected.push(line);
	}
	yield `skips: ${ran} ran, ${expected} skipped as expected, ${unexpected.length} unexpected\n`;
	for (const line of unexpected) yield `skips: unexpected: ${line}\n`;
	if (unexpected.length) process.exitCode = 1;
}
