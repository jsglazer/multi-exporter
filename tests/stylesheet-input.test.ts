import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindStylesheetInput } from '../src/shell/stylesheet-input';

/**
 * Update008 regression test. Audit finding (Low): the profile stylesheet was saved only on
 * `change` (blur), so closing settings straight after typing lost the edit.
 */
class FakeTextarea {
	value = '';
	private readonly listeners = new Map<string, (() => void)[]>();

	addEventListener(type: string, listener: () => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	fire(type: string): void {
		for (const listener of this.listeners.get(type) ?? []) listener();
	}

	type(text: string): void {
		this.value = text;
		this.fire('input');
	}
}

describe('bindStylesheetInput', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		(globalThis as { window?: unknown }).window = globalThis;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('commits while typing, after a pause, without waiting for blur', () => {
		const textarea = new FakeTextarea();
		const commits: string[] = [];
		bindStylesheetInput(textarea, (value) => commits.push(value), 500);

		textarea.type('h1 {');
		textarea.type('h1 { color: red; }');
		expect(commits).toEqual([]);
		vi.advanceTimersByTime(500);
		expect(commits).toEqual(['h1 { color: red; }']);
	});

	it('commits at once on change, and does not commit the same value twice', () => {
		const textarea = new FakeTextarea();
		const commits: string[] = [];
		bindStylesheetInput(textarea, (value) => commits.push(value), 500);

		textarea.type('p {}');
		textarea.fire('change');
		expect(commits).toEqual(['p {}']);
		vi.advanceTimersByTime(1000);
		expect(commits).toEqual(['p {}']);
	});

	it('does nothing when the text did not change', () => {
		const textarea = new FakeTextarea();
		textarea.value = 'same';
		const commits: string[] = [];
		bindStylesheetInput(textarea, (value) => commits.push(value), 500);
		textarea.fire('change');
		expect(commits).toEqual([]);
	});
});
