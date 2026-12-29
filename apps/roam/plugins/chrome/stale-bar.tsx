// The page while its data may be older than Pi's (`frame.tsx`): the title bar's chip names the connection in a word,
// this says what that means for what the page shows, above the view, so a reader who comes back to a screen left in
// another window (a phone in a pocket, a tab in the background) knows the screen is not current rather than reading an
// old screen as a live one. Not a live region of its own: the chip's is, and two announcements of one change are noise.

import type { ConnectionState } from "@earendil-works/pi-roam/v1";
import { CloudOffIcon, CloudSyncIcon, PageConnection, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { messages } from "./messages.ts";
import styles from "./stale-bar.module.css";

/**
 * How long the page may be without its connection before the band says so: a tab waking, a server restarting or a page
 * loading has its link back at once, and a band that blinks for a tenth of a second says less than it costs. The chip
 * shows every state from the first frame, also these.
 */
const SHOWN_AFTER_MS = 400;

/** The icon of each state the band shows; the word is the chip's own. */
const SHOWN = {
	connecting: CloudSyncIcon,
	waiting: CloudOffIcon,
} as const;

/** The words over the view while the page is not current; nothing while it is connected. */
export function StaleBar() {
	const { t } = useMessages(messages);
	const state: ConnectionState | undefined = useRegistry(PageConnection);
	const stale = state === "connecting" || state === "waiting";
	// Once up it stays up for as long as the page is not connected, however its attempts alternate (each failure is a
	// `waiting`, each try a `connecting`): only the icon follows them.
	const [shown, setShown] = useState(false);
	useEffect(() => {
		if (!stale) {
			setShown(false);
			return;
		}
		const timer = setTimeout(() => setShown(true), SHOWN_AFTER_MS);
		return () => clearTimeout(timer);
	}, [stale]);
	if (!shown || !stale || state === undefined) return null;
	const Icon = SHOWN[state];
	return (
		<div className={styles.bar} data-stale-bar={state}>
			<Icon />
			<span className={styles.words}>{t("showingLast")}</span>
		</div>
	);
}
