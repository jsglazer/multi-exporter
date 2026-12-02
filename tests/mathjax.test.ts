import { describe, expect, it, vi } from 'vitest';
import { containsMath, mathJaxCss } from '../src/shell/mathjax';

/**
 * The one decision in the MathJax bridge that is testable without a browser: whether a
 * serialised document needs the stylesheet at all.
 *
 * Everything else in that module reads the live CSSOM and fetches `app://` URLs, which only
 * exist inside Obsidian — there is nothing a fake could stand in for that would still be
 * testing anything.
 */
describe('containsMath', () => {
	it('recognises a rendered formula', () => {
		expect(containsMath('<p>x <mjx-container class="MathJax"><mjx-math/></mjx-container></p>')).toBe(true);
	});

	// The cost of a false positive is a megabyte of inlined fonts on a document with no
	// formulas in it, so prose that merely talks about maths must not trigger it.
	it('is not fooled by prose about maths', () => {
		expect(containsMath('<p>MathJax renders $x$ as an mjx-container element.</p>')).toBe(false);
	});

	it('says no for an empty document', () => {
		expect(containsMath('')).toBe(false);
	});
});

/**
 * Update008 regression tests.
 *
 * Audit finding (Medium): the stylesheet text was cached for the life of the plugin. MathJax
 * adds rules as it meets new glyphs, so later exports printed formulas with glyphs missing; and
 * an empty read (MathJax not loaded yet) was cached too, blanking every formula until restart.
 */
describe('mathJaxCss re-reads the stylesheet on every export', () => {
	const MATH = '<p><mjx-container class="MathJax"></mjx-container></p>';

	it('does not remember an empty result', async () => {
		expect(await mathJaxCss(MATH, () => '')).toBe('');
		expect(await mathJaxCss(MATH, () => 'mjx-c.mjx-c41::before { content: "A"; }')).toContain('mjx-c41');
	});

	it('picks up rules MathJax added since the last export', async () => {
		expect(await mathJaxCss(MATH, () => 'mjx-c.mjx-c41::before { content: "A"; }')).not.toContain('mjx-c42');
		const later = await mathJaxCss(MATH, () => 'mjx-c.mjx-c41::before { content: "A"; }\nmjx-c.mjx-c42::before { content: "B"; }');
		expect(later).toContain('mjx-c42');
	});

	it('does not remember a failed read', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		expect(
			await mathJaxCss(MATH, () => {
				throw new Error('SecurityError');
			}),
		).toBe('');
		expect(await mathJaxCss(MATH, () => 'mjx-c { display: inline-block; }')).toContain('mjx-c');
		warn.mockRestore();
	});

	it('still skips documents without maths entirely', async () => {
		const read = vi.fn(() => 'mjx-c {}');
		expect(await mathJaxCss('<p>plain</p>', read)).toBe('');
		expect(read).not.toHaveBeenCalled();
	});
});
