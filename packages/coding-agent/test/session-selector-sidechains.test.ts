import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SessionInfo } from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const CTRL_B = "\x02";

async function flushPromises(): Promise<void> {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

function stripAnsi(text: string): string {
	return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function makeSession(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
	return {
		path: overrides.path ?? `/tmp/${overrides.id}.jsonl`,
		id: overrides.id,
		cwd: overrides.cwd ?? "",
		name: overrides.name,
		parentSessionPath: overrides.parentSessionPath,
		sidechain: overrides.sidechain,
		created: overrides.created ?? new Date(0),
		modified: overrides.modified ?? new Date(0),
		messageCount: overrides.messageCount ?? 1,
		firstMessage: overrides.firstMessage ?? "hello",
		allMessagesText: overrides.allMessagesText ?? "hello",
	};
}

async function createSelector(
	sessions: SessionInfo[],
	options?: { showSidechains?: boolean; currentSessionFilePath?: string },
): Promise<SessionSelectorComponent> {
	const selector = new SessionSelectorComponent(
		async () => sessions,
		async () => [],
		() => {},
		() => {},
		() => {},
		() => {},
		{ keybindings: new KeybindingsManager(), showSidechains: options?.showSidechains },
		options?.currentSessionFilePath,
	);
	await flushPromises();
	return selector;
}

function renderList(selector: SessionSelectorComponent): string {
	return stripAnsi(selector.render(120).join("\n"));
}

describe("session selector spawned-session filter", () => {
	beforeAll(() => {
		// session selector uses the global theme instance
		initTheme("dark");
	});

	beforeEach(() => {
		// Ensure test isolation: keybindings are a global singleton
		setKeybindings(new KeybindingsManager());
	});

	it("hides spawned sessions by default and shows them when enabled", async () => {
		const sessions = [
			makeSession({ id: "mine", firstMessage: "my own work" }),
			makeSession({ id: "spawn", firstMessage: "subagent task", sidechain: true }),
		];

		const selector = await createSelector(sessions);
		expect(renderList(selector)).toContain("my own work");
		expect(renderList(selector)).not.toContain("subagent task");

		const shown = await createSelector(sessions, { showSidechains: true });
		expect(renderList(shown)).toContain("subagent task");
	});

	it("reveals spawned sessions on the toggle key", async () => {
		const sessions = [
			makeSession({ id: "mine", firstMessage: "my own work" }),
			makeSession({ id: "spawn", firstMessage: "subagent task", sidechain: true }),
		];
		const selector = await createSelector(sessions);
		const list = selector.getSessionList();
		expect(renderList(selector)).not.toContain("subagent task");

		list.handleInput(CTRL_B);
		expect(renderList(selector)).toContain("subagent task");

		list.handleInput(CTRL_B);
		expect(renderList(selector)).not.toContain("subagent task");
	});

	it("keeps the active session listed even when it is a spawned one", async () => {
		const current = makeSession({ id: "spawn", firstMessage: "subagent task", sidechain: true });
		const selector = await createSelector([current], { currentSessionFilePath: current.path });

		expect(renderList(selector)).toContain("subagent task");
	});

	it("points at the toggle key when every session is hidden", async () => {
		const selector = await createSelector([
			makeSession({ id: "spawn", firstMessage: "subagent task", sidechain: true }),
		]);
		const rendered = renderList(selector);

		expect(rendered).toContain("No sessions here.");
		expect(rendered).toContain("ctrl+b");
	});
});
