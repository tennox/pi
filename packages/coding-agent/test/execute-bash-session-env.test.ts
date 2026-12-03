import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

// User-entered `!`/`!!` commands and RPC `bash` run through AgentSession.executeBash,
// which has no extension context, so it has to build the PI_* session variables from
// the session itself. Inherited values must not survive.
describe("executeBash session environment", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-exec-bash-env-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("exposes the current session to the shell and clears inherited values", async () => {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.create(tempDir, join(agentDir, "sessions"), {
			id: "bash-exec-env-test",
		});
		const resourceLoader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
		await resourceLoader.reload();

		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model,
			thinkingLevel: "high",
			settingsManager,
			sessionManager,
			resourceLoader,
		});

		// Every variable must come from this session, not from the environment Pi
		// inherited: seed all five with stale values and check each one.
		const staleValues = {
			PI_SESSION_ID: "stale-session-id",
			PI_SESSION_FILE: "/tmp/stale-session.jsonl",
			PI_PROVIDER: "stale-provider",
			PI_MODEL: "stale-model",
			PI_REASONING_LEVEL: "max",
		};
		const inherited = Object.fromEntries(Object.keys(staleValues).map((key) => [key, process.env[key]]));
		for (const [key, value] of Object.entries(staleValues)) process.env[key] = value;
		try {
			const result = await session.executeBash(
				`printf '%s' "$PI_SESSION_ID|$PI_SESSION_FILE|$PI_PROVIDER|$PI_MODEL|$PI_REASONING_LEVEL"`,
			);
			expect(result.exitCode).toBe(0);
			expect(result.output).toBe(
				[session.sessionId, session.sessionFile ?? "", model.provider, model.id, session.thinkingLevel].join("|"),
			);
		} finally {
			for (const [key, value] of Object.entries(inherited)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}

		session.dispose();
	});
});
