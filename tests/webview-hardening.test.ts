import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createPreviewWebview,
	PREVIEW_PARTITION,
	PREVIEW_WEB_PREFERENCES,
} from '../src/adapter/obsidian-internals';
import { bootstrapScript, NAVIGATION_GUARD, paginateScript, stageSourceScript } from '../src/shell/guest-scripts';

/**
 * Update008 regression tests. Audit finding (Low): the preview webview ran unsandboxed, in a
 * persistent partition, and nothing stopped it navigating to a page a note linked to.
 * Audit finding (Low): every fit-to-pages attempt re-sent the whole serialised document.
 */

class FakeWebviewElement {
	readonly attributes = new Map<string, string>();
	readonly listeners = new Map<string, (() => void)[]>();
	stopped = 0;
	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}
	addEventListener(type: string, listener: () => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	removeEventListener(): void {}
	stop(): void {
		this.stopped++;
	}
	isLoading(): boolean {
		return false;
	}
	fire(type: string): void {
		for (const listener of this.listeners.get(type) ?? []) listener();
	}
}

describe('preview webview hardening', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		(globalThis as { window?: unknown }).window = globalThis;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function create(): FakeWebviewElement {
		const element = new FakeWebviewElement();
		const parent = {
			ownerDocument: { createElement: () => element },
			appendChild: () => undefined,
		};
		createPreviewWebview(parent as never, PREVIEW_PARTITION);
		return element;
	}

	it('runs the guest sandboxed, without Node', () => {
		expect(PREVIEW_WEB_PREFERENCES).toContain('sandbox=yes');
		expect(PREVIEW_WEB_PREFERENCES).not.toContain('sandbox=no');
		const element = create();
		expect(element.attributes.get('webpreferences')).toBe(PREVIEW_WEB_PREFERENCES);
		expect(element.attributes.get('nodeintegration')).toBe('off');
	});

	it('uses an in-memory partition', () => {
		expect(PREVIEW_PARTITION.startsWith('persist:')).toBe(false);
		expect(create().attributes.get('partition')).toBe(PREVIEW_PARTITION);
	});

	it('stops any navigation away from the preview document', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const element = create();
		element.fire('will-navigate');
		expect(element.stopped).toBe(1);
		warn.mockRestore();
	});
});

describe('guest navigation guard', () => {
	it('is installed by the bootstrap, after document.open() would have cleared it', () => {
		const script = bootstrapScript('/* paged.js */');
		const close = script.indexOf('document.close()');
		const guard = script.indexOf('addEventListener(type, block, true)');
		expect(close).toBeGreaterThan(-1);
		expect(guard).toBeGreaterThan(close);
	});

	it('cancels link clicks and form submits, and leaves other clicks alone', () => {
		const listeners = new Map<string, (event: unknown) => void>();
		const fakeWindow = {
			addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
			open: (): unknown => 'opened',
		};
		new Function('window', `return ${NAVIGATION_GUARD};`)(fakeWindow);

		const event = (type: string, insideLink: boolean) => {
			const fired = { type, prevented: false, target: { closest: () => (insideLink ? {} : null) }, preventDefault() { this.prevented = true; } };
			listeners.get(type)?.(fired);
			return fired.prevented;
		};
		expect(event('click', true)).toBe(true);
		expect(event('auxclick', true)).toBe(true);
		expect(event('click', false)).toBe(false);
		expect(event('submit', false)).toBe(true);
		expect(fakeWindow.open()).toBeNull();
	});
});

describe('staged pagination source', () => {
	it('sends the document once, and each attempt only the CSS', () => {
		const html = `<p>${'x'.repeat(10000)}</p>`;
		expect(stageSourceScript(html, 'mjx {}')).toContain('x'.repeat(10000));
		const attempt = paginateScript('h1 { color: red; }', false);
		expect(attempt).not.toContain('xxxxxxxxxx');
		expect(attempt).toContain('window.__mxStagedHtml');
		expect(attempt.length).toBeLessThan(20000);
	});
});
