import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionHeader } from "../src/core/session-manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-sidechain-detection-"));
	tempDirs.push(dir);
	return dir;
}

function writeSessionFile(path: string, header: SessionHeader, entryTimestamps: string[]): void {
	const lines = [JSON.stringify(header)];
	entryTimestamps.forEach((timestamp, index) => {
		lines.push(
			JSON.stringify({
				type: "message",
				id: `entry-${index}`,
				parentId: index === 0 ? null : `entry-${index - 1}`,
				timestamp,
				message: { role: "user", content: `message ${index}`, timestamp: Date.parse(timestamp) },
			}),
		);
	});
	writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
}

function header(timestamp: string, parentSession?: string): SessionHeader {
	return {
		type: "session",
		version: 3,
		id: `session-${timestamp}`,
		timestamp,
		cwd: "/tmp/project",
		parentSession,
	};
}

describe("SessionInfo.sidechain", () => {
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("flags a spawned session: parent header, transcript starts after it", async () => {
		const dir = createTempDir();
		writeSessionFile(join(dir, "a.jsonl"), header("2026-01-01T10:00:00.000Z", "/tmp/parent.jsonl"), [
			"2026-01-01T10:00:01.000Z",
			"2026-01-01T10:00:02.000Z",
		]);

		const sessions = await SessionManager.list("/tmp/project", dir);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]!.sidechain).toBe(true);
	});

	it("flags a spawned session whose setup entries share the header timestamp", async () => {
		const dir = createTempDir();
		writeSessionFile(join(dir, "a.jsonl"), header("2026-01-01T10:00:00.000Z", "/tmp/parent.jsonl"), [
			"2026-01-01T10:00:00.000Z",
			"2026-01-01T10:00:03.000Z",
		]);

		const sessions = await SessionManager.list("/tmp/project", dir);
		expect(sessions[0]!.sidechain).toBe(true);
	});

	it("flags a spawned session that has not written an entry yet", async () => {
		const dir = createTempDir();
		writeSessionFile(join(dir, "a.jsonl"), header("2026-01-01T10:00:00.000Z", "/tmp/parent.jsonl"), []);

		const sessions = await SessionManager.list("/tmp/project", dir);
		expect(sessions[0]!.sidechain).toBe(true);
	});

	it("does not flag a forked session: inherited entries predate its header", async () => {
		const dir = createTempDir();
		writeSessionFile(join(dir, "a.jsonl"), header("2026-01-01T10:00:00.000Z", "/tmp/parent.jsonl"), [
			"2026-01-01T09:00:00.000Z",
			"2026-01-01T10:00:01.000Z",
		]);

		const sessions = await SessionManager.list("/tmp/project", dir);
		expect(sessions[0]!.sidechain).toBe(false);
	});

	it("does not flag a session without a parent", async () => {
		const dir = createTempDir();
		writeSessionFile(join(dir, "a.jsonl"), header("2026-01-01T10:00:00.000Z"), ["2026-01-01T10:00:01.000Z"]);

		const sessions = await SessionManager.list("/tmp/project", dir);
		expect(sessions[0]!.sidechain).toBe(false);
	});
});
