/**
 * A single-flight guard for an export button.
 *
 * The guard is taken **before** the first `await`, which is the native file dialog. Setting a
 * `running` flag only after the dialog returned left a window the length of the dialog: a
 * second click (or Enter on the still-focused button) opened a second dialog, and two exports
 * then ran at once through the same webview and wrote over each other's output.
 *
 * Pure and synchronous at the point that matters, so it is tested headlessly; the modals only
 * call `run`.
 */
export class RunGuard {
	private active = false;

	/** Whether a run is in progress, dialog included. */
	get running(): boolean {
		return this.active;
	}

	/**
	 * Run `task` unless a run is already in progress, in which case nothing is invoked and
	 * `undefined` comes back. The guard is released however the task ends.
	 */
	async run<T>(task: () => Promise<T>): Promise<T | undefined> {
		if (this.active) return undefined;
		this.active = true;
		try {
			return await task();
		} finally {
			this.active = false;
		}
	}
}
