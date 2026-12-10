/**
 * Program Status Protocol (OSC 7501): a program tells the terminal whether it is idle, working,
 * blocked on the user, done, or failed. Reports address one record on the terminal: the root
 * record without an `id`, or a named child record with one (see {@link ProgramStatus.id}).
 *
 * Spec: https://www.superlogical.com/rex/docs/build/program-status
 */

import { replaceControlCharacters } from "./utils.ts";

export interface ProgramStatus {
	/** `clear` removes the status instead of reporting one. */
	state: "idle" | "working" | "blocked" | "done" | "error" | "clear";
	/** Stable program name, `[A-Za-z0-9_.+-]{1,32}`. Other values are omitted. */
	app?: string;
	/** What a blocked program waits for. Omitted for other states. */
	kind?: "permission" | "question" | "auth";
	/**
	 * The record's id path (`segment("/"segment)*`, `[A-Za-z0-9_.+-]{1,32}` per segment, at most 8
	 * levels). Every report carrying the same id replaces that record completely. Omitted, the
	 * report addresses the root record. A report whose id does not fit the grammar is dropped
	 * whole — the terminal ignores a malformed id pair, which would otherwise let the report fall
	 * back to the root record and overwrite it.
	 */
	id?: string;
	/** Short label for the record (`title`), for programs that report several records. Control
	 * characters become spaces; longer text is cut to the spec limit. */
	title?: string;
	/** One human-readable line. Control characters become spaces; longer text is cut to the spec limit. */
	message?: string;
}

/** Feature detection query. A supporting terminal replies with the same body. */
export const PROGRAM_STATUS_QUERY = "\x1b]7501;?\x1b\\";

/** The reply to {@link PROGRAM_STATUS_QUERY}. Later spec revisions may add pairs after the `?`. */
export function isProgramStatusReply(sequence: string): boolean {
	return /^\x1b\]7501;\?[^\x07\x1b]*(?:\x07|\x1b\\)$/.test(sequence);
}

const APP_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;
const ID_SEGMENT_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;
const MAX_ID_LEVELS = 8;
const MAX_ID_BYTES = 128;
/** Decoded `msg` limit. Its base64 encoding stays under the 2732-byte encoded limit. */
const MAX_MESSAGE_BYTES = 2048;
/** Decoded `title` limit. Its base64 encoding stays under the 256-byte encoded limit. */
const MAX_TITLE_BYTES = 192;

function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char, "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += char.length;
	}
	return text.slice(0, end);
}

/** The id as it fits the spec grammar, or undefined when it does not. */
export function programStatusId(id: string): string | undefined {
	if (Buffer.byteLength(id, "utf8") > MAX_ID_BYTES) return undefined;
	const segments = id.split("/");
	if (segments.length > MAX_ID_LEVELS) return undefined;
	return segments.every((segment) => ID_SEGMENT_PATTERN.test(segment)) ? id : undefined;
}

/**
 * Encode a status report. Terminals discard reports whose text contains control characters, so they are
 * replaced. Returns an empty string for a report that addresses an id outside the grammar: the terminal
 * would drop the malformed id pair and apply the rest to the root record, so the whole report goes
 * nowhere instead.
 */
export function formatProgramStatus(status: ProgramStatus): string {
	const pairs = [`state=${status.state}`];
	if (status.id !== undefined) {
		const id = programStatusId(status.id);
		if (id === undefined) return "";
		pairs.push(`id=${id}`);
	}
	if (status.app !== undefined && APP_PATTERN.test(status.app)) pairs.push(`app=${status.app}`);
	if (status.state === "blocked" && status.kind) pairs.push(`kind=${status.kind}`);
	const title = truncateUtf8(replaceControlCharacters(status.title ?? "").trim(), MAX_TITLE_BYTES);
	if (title) pairs.push(`title=${Buffer.from(title, "utf8").toString("base64")}`);
	const message = truncateUtf8(replaceControlCharacters(status.message ?? "").trim(), MAX_MESSAGE_BYTES);
	if (message) pairs.push(`msg=${Buffer.from(message, "utf8").toString("base64")}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}
