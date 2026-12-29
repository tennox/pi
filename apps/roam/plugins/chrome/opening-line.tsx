// A move whose page is not decided yet (`frame.tsx`): the page before it stays drawn (target-api §21, "While the next
// address loads"), so a thin line at the main area's top says the press went somewhere, and a screen reader hears
// "Opening…". It keeps its place in the frame (empty while a page loads at once) so the first slow move is announced
// too; the frame shows it after a short wait, so a move that decides at once never blinks it.

import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";
import styles from "./opening-line.module.css";

/** The line: empty and still while no move is loading (`shown`), moving while one is. */
export function OpeningLine({ shown }: { readonly shown: boolean }) {
	const { t } = useMessages(messages);
	return (
		<output className={styles.line} data-opening={shown ? "" : undefined} aria-live="polite">
			{shown ? <span className={styles.words}>{t("opening")}</span> : null}
		</output>
	);
}
