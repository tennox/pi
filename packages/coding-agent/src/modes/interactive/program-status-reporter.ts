import { type ProgramStatus, programStatusId, type Terminal } from "@earendil-works/pi-tui";
import { APP_NAME } from "../../config.ts";
import type { AgentSessionEvent } from "../../core/agent-session.ts";

export type BlockedStatus = {
	kind: NonNullable<ProgramStatus["kind"]>;
	/** The question's first line: the record's `title`. */
	message: string;
	/** The dialog's detail lines (paths and the like), flattened. Part of the record's `msg`. */
	details?: string;
};

/**
 * The single blocked-status source behind `ctx.ui.setProgramStatus()`: one key shared by every extension, so
 * the most recently set status wins. Unlike the dialog sources, it has a lifecycle of its own — the reporter
 * drops it on `agent_start` and in `reset()`, and interactive mode drops it in `resetExtensionUI()`.
 */
export const EXTENSION_BLOCKED_SOURCE = "extension";

/** Blocked status for a dialog. Its first line is the question; later lines hold details such as paths. */
export function dialogBlockedStatus(kind: BlockedStatus["kind"], title: string): BlockedStatus {
	const [question = "", ...rest] = title.split(/\r?\n/);
	const details = rest.join(" ").replace(/\s+/g, " ").trim();
	return details ? { kind, message: question.trim(), details } : { kind, message: question.trim() };
}

function firstLine(text: string | undefined): string {
	return text?.split(/\r?\n/, 1)[0]?.trim() || "Error";
}

/**
 * The record every report addresses: `agent/<registry id>`, so a consumer that resolves agents by
 * their `+agent/registry` id (Robbi's agent rows, a Rex board) can find this pane's live record
 * without knowing where the pane is. The dashes of a session UUID are stripped so the token fits
 * the spec's 32-byte id segment; a registry id outside the grammar falls back to the root record
 * (no id), which keeps the state visible even though it is no longer addressable.
 */
function recordId(registryId: string | undefined): string | undefined {
	if (!registryId) return undefined;
	return programStatusId(`agent/${registryId.replaceAll("-", "")}`);
}

/**
 * Reports interactive-mode state to the terminal (OSC 7501): `working` during agent runs and
 * compaction, `blocked` while a dialog waits for the user, then `done`, `error`, or `idle` once the run
 * settles. Prompts and assistant output are never reported.
 *
 * Every report is addressed to the `agent/<registry id>` record ({@link recordId}) and carries the
 * session name beside the current status, so both stay visible wherever a client shows the record
 * (Chompy's board cards, Rex tabs, a phone watcher composing buzzes):
 *
 * - `title` is the session name as-is (the concise `+<project tag> · <title>` identity), except on a
 *   blocked record, where it is the dialog's question — clients that prefer a record's title lead
 *   with what the agent is asking, which renders best.
 * - `msg` is the current status: the LLM-generated activity line ({@link setStatusLine}, falling
 *   back to the session name) for working, done, and idle records, the first line of errors for
 *   error records, `Compacting context` while compacting, and — on a blocked record — the session
 *   name beside the question's context (question and dialog details), so the question and identity
 *   survive even where only `msg` is shown.
 */
export class ProgramStatusReporter {
	private readonly getTerminal: () => Terminal;
	private readonly getSessionName: () => string | undefined;
	private readonly getRegistryId: () => string | undefined;
	private runActive = false;
	private compacting = false;
	/** Outcome of the current run, reported once it settles. */
	private runResult: ProgramStatus = { state: "done" };
	/** Status while no run is active. */
	private restingStatus: ProgramStatus = { state: "idle" };
	/** Open dialogs by source, in the order they opened. The most recent one is reported. */
	private readonly blocked = new Map<string, BlockedStatus>();
	/** The LLM-generated activity line reported as `msg` outside error and blocked records. */
	private statusLine: string | undefined;
	private lastReport: string | undefined;

	constructor(
		getTerminal: () => Terminal,
		getSessionName: () => string | undefined,
		getRegistryId: () => string | undefined = () => undefined,
	) {
		this.getTerminal = getTerminal;
		this.getSessionName = getSessionName;
		this.getRegistryId = getRegistryId;
	}

	handleEvent(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.runActive = true;
				this.runResult = { state: "done" };
				// The user's answer starts the run, so an extension's standing question no longer applies.
				// Dialog sources clear themselves when their dialog closes; only the extension source is dropped here.
				this.blocked.delete(EXTENSION_BLOCKED_SOURCE);
				break;
			case "message_end":
				// The latest response decides the outcome, so a retried error is replaced by its successful retry.
				if (event.message.role !== "assistant") return;
				this.runResult =
					event.message.stopReason === "error"
						? { state: "error", message: firstLine(event.message.errorMessage) }
						: { state: "done" };
				break;
			case "compaction_start":
				this.compacting = true;
				break;
			case "compaction_end":
				this.compacting = false;
				if (this.runActive) {
					// A failed recovery compaction ends the run unless a later response succeeds.
					if (event.aborted) this.runResult = { state: "idle" };
					else if (event.errorMessage) this.runResult = { state: "error", message: firstLine(event.errorMessage) };
				} else if (event.aborted) {
					this.restingStatus = { state: "idle" };
				} else if (event.reason === "manual") {
					this.restingStatus = event.errorMessage
						? { state: "error", message: firstLine(event.errorMessage) }
						: { state: "done" };
				}
				break;
			case "agent_settled":
				this.runActive = false;
				this.restingStatus = event.aborted ? { state: "idle" } : this.runResult;
				break;
			case "session_info_changed":
				// The session name is every record's `title` (and its `msg` fallback).
				break;
			default:
				return;
		}
		this.report();
	}

	/** Report `blocked` for a dialog until it is cleared with `undefined`. Reopening a source replaces it. */
	setBlocked(source: string, status: BlockedStatus | undefined): void {
		this.blocked.delete(source);
		if (status) this.blocked.set(source, status);
		this.report();
	}

	/** Replace the reported activity line (`msg` of working, done, and idle records). */
	setStatusLine(line: string | undefined): void {
		this.statusLine = line;
		this.report();
	}

	/** Forget the previous session's run, for example after switching sessions. */
	reset(): void {
		this.runActive = false;
		this.compacting = false;
		this.runResult = { state: "done" };
		this.restingStatus = { state: "idle" };
		this.statusLine = undefined;
		// The next session's extensions get a fresh context and cannot clear the old one's standing status.
		this.blocked.delete(EXTENSION_BLOCKED_SOURCE);
		this.report();
	}

	report(): void {
		const status: ProgramStatus = { ...this.currentStatus(), app: APP_NAME };
		const id = recordId(this.getRegistryId());
		if (id !== undefined) status.id = id;
		const key = JSON.stringify(status);
		if (key === this.lastReport) return;
		this.lastReport = key;
		this.getTerminal().setProgramStatus(status);
	}

	private currentStatus(): ProgramStatus {
		const name = this.getSessionName();
		const blocked = [...this.blocked.values()].at(-1);
		// The question leads a blocked record: `title` is what a client shows where a label belongs.
		// Its message then carries the session name beside the question's context, so the record keeps
		// the concise identity and the question even where only `msg` is shown.
		if (blocked) {
			const message = [name, blocked.message, blocked.details].filter(Boolean).join(" · ");
			return { state: "blocked", kind: blocked.kind, title: blocked.message, message };
		}
		if (this.compacting) return { state: "working", title: name, message: "Compacting context" };
		const status = this.runActive ? { state: "working" as const } : this.restingStatus;
		// An error record reports the error; the other states report what the agent is doing.
		if (status.state === "error") return { ...status, title: name };
		return { ...status, title: name, message: this.statusLine ?? name };
	}
}
