/**
 * Commit a stylesheet textarea as it is typed, not only when it loses focus.
 *
 * `change` fires on blur. Typing CSS and then closing the settings window — or Obsidian —
 * without clicking elsewhere first threw the edit away, and an export started from the
 * command palette while the textarea still had focus printed the old stylesheet. Each `input`
 * now schedules a commit after a short pause; `change` (blur) commits at once and cancels any
 * pending one, so the last value always wins and a burst of keystrokes costs one save.
 */

/** Long enough to coalesce a burst of typing into one save; short enough to never be noticed. */
export const STYLESHEET_COMMIT_DELAY_MS = 500;

export interface StylesheetInputLike {
	readonly value: string;
	addEventListener(type: 'input' | 'change', listener: () => void): void;
}

/** Wire `textarea` so `commit` runs debounced on `input` and immediately on `change`. Returns a flush. */
export function bindStylesheetInput(
	textarea: StylesheetInputLike,
	commit: (value: string) => void,
	delayMs = STYLESHEET_COMMIT_DELAY_MS,
): () => void {
	let timer: number | null = null;
	let committed = textarea.value;

	const flush = (): void => {
		if (timer !== null) {
			window.clearTimeout(timer);
			timer = null;
		}
		if (textarea.value === committed) return;
		committed = textarea.value;
		commit(committed);
	};

	textarea.addEventListener('input', () => {
		if (timer !== null) window.clearTimeout(timer);
		timer = window.setTimeout(flush, delayMs);
	});
	textarea.addEventListener('change', flush);
	return flush;
}
