/**
 * A stand-in for the `obsidian` module, for shell-level tests.
 *
 * The real package ships type declarations only, so nothing under `src/shell/` can be loaded
 * in node without one. This provides just enough of each class the shell constructs or tests
 * against with `instanceof` — no behaviour beyond what the tests read back. Used through
 * `vi.mock('obsidian', () => import('./fakes/obsidian-mock'))`.
 */

export const notices: string[] = [];

export class Notice {
	constructor(message: string) {
		notices.push(message);
	}
}

export class Modal {
	closed = 0;
	readonly contentEl = { empty: (): void => undefined };
	constructor(readonly app: unknown) {}
	close(): void {
		this.closed++;
	}
}

/** Chainable no-op: every method returns the setting itself. */
export class Setting {
	constructor(_containerEl: unknown) {
		return new Proxy(this, { get: (target, key) => (key in target ? target[key as keyof Setting] : () => target) });
	}
}

export class PluginSettingTab {}

export class TFile {
	path = '';
	basename = '';
	stat = { size: 0, ctime: 0, mtime: 0 };
}

export class TFolder {
	path = '';
	name = '';
	children: unknown[] = [];
}

export class Component {
	static loaded = 0;
	static unloaded = 0;
	load(): void {
		Component.loaded++;
	}
	unload(): void {
		Component.unloaded++;
	}
}

export const MarkdownRenderer = {
	render: (): Promise<void> => Promise.resolve(),
};

export class FileSystemAdapter {
	getBasePath(): string {
		return '/vault';
	}
}

export const requestUrl = (): Promise<unknown> => Promise.reject(new Error('requestUrl not stubbed'));
export const sanitizeHTMLToDom = (): unknown => null;
export const getFrontMatterInfo = (): unknown => ({ exists: false, contentStart: 0 });
