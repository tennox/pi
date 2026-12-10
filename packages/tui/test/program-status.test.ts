import assert from "node:assert";
import { describe, it } from "node:test";
import { formatProgramStatus, programStatusId } from "../src/program-status.ts";

/** One report pair's raw value. Base64 values never contain `:`, so splitting is safe. */
function pair(report: string, key: string): string {
	const body = report.slice("\x1b]7501;".length, -2);
	const found = body.split(":").find((p) => p.startsWith(`${key}=`));
	assert.ok(found, `no ${key} pair in ${body}`);
	return found.slice(key.length + 1);
}

function decode(value: string): string {
	return Buffer.from(value, "base64").toString("utf8");
}

describe("programStatusId", () => {
	it("accepts the record path grammar", () => {
		assert.equal(programStatusId("agent/01a25c89c60e7a5bbfda0c064ba4e565"), "agent/01a25c89c60e7a5bbfda0c064ba4e565");
		assert.equal(programStatusId("build/test"), "build/test");
	});

	it("rejects ids outside the grammar", () => {
		assert.equal(programStatusId(""), undefined);
		assert.equal(programStatusId("bad segment"), undefined);
		assert.equal(programStatusId("bad:colon"), undefined);
		assert.equal(programStatusId("x".repeat(33)), undefined);
		assert.equal(programStatusId("a/b/c/d/e/f/g/h/i"), undefined);
		// A dashed session UUID does not fit one 32-byte segment.
		assert.equal(programStatusId("agent/01a25c89-c60e-7a5b-bfda-0c064ba4e565"), undefined);
	});
});

describe("formatProgramStatus", () => {
	it("keeps the root-record format without id and title", () => {
		assert.equal(formatProgramStatus({ state: "working", app: "pi" }), "\x1b]7501;state=working:app=pi\x1b\\");
	});

	it("addresses the record named by id", () => {
		assert.equal(
			formatProgramStatus({ state: "working", app: "pi", id: "agent/abc123" }),
			"\x1b]7501;state=working:id=agent/abc123:app=pi\x1b\\",
		);
	});

	it("drops a report whose id does not fit the grammar instead of addressing the root record", () => {
		assert.equal(formatProgramStatus({ state: "working", id: "bad segment" }), "");
	});

	it("encodes title and msg as base64", () => {
		assert.equal(
			formatProgramStatus({ state: "done", title: "Question", message: "Deploy?" }),
			"\x1b]7501;state=done:title=UXVlc3Rpb24=:msg=RGVwbG95Pw==\x1b\\",
		);
	});

	it("cuts title to its decoded limit so the encoded form stays within the cap", () => {
		const report = formatProgramStatus({ state: "done", title: "x".repeat(300) });
		assert.equal(decode(pair(report, "title")).length, 192);
	});

	it("replaces control characters in free text", () => {
		const report = formatProgramStatus({ state: "done", title: "line1\nline2" });
		assert.equal(decode(pair(report, "title")), "line1 line2");
	});
});
