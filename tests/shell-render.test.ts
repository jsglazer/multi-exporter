import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Update008 regression test. Audit finding (Low): a render or stability wait that threw left
 * its `Component` loaded and its container attached to the render host, because the pipeline
 * only releases notes that were returned to it.
 */

vi.mock('obsidian', () => import('./fakes/obsidian-mock'));
const stability = vi.fn((): Promise<void> => Promise.resolve());
vi.mock('../src/shell/dom-stability', () => ({ waitForDomStability: () => stability() }));

const obsidian = await import('./fakes/obsidian-mock');
const { ObsidianDocumentRenderer } = await import('../src/shell/render');

function setup() {
	const file = Object.assign(new obsidian.TFile(), { path: 'Note.md', basename: 'Note' });
	const containers: { detached: number; detach(): void }[] = [];
	const host = {
		createDiv: () => {
			const container = { detached: 0, detach() { this.detached++; } };
			containers.push(container);
			return container;
		},
	};
	const app = {
		vault: { getAbstractFileByPath: () => file, cachedRead: () => Promise.resolve('# Note') },
		metadataCache: { getFileCache: () => null },
		plugins: { plugins: {}, enabledPlugins: new Set() },
	};
	const renderer = new ObsidianDocumentRenderer(app as never, host as never);
	return { renderer, containers };
}

describe('ObsidianDocumentRenderer cleans up a failed render', () => {
	beforeEach(() => {
		obsidian.Component.loaded = 0;
		obsidian.Component.unloaded = 0;
		stability.mockReset();
		stability.mockImplementation(() => Promise.resolve());
	});

	it('unloads the component and detaches the container when the markdown render throws', async () => {
		const spy = vi.spyOn(obsidian.MarkdownRenderer, 'render').mockRejectedValueOnce(new Error('post-processor threw'));
		const { renderer, containers } = setup();

		await expect(renderer.render('Note.md')).rejects.toThrow('post-processor threw');
		expect(obsidian.Component.unloaded).toBe(obsidian.Component.loaded);
		expect(containers[0]?.detached).toBe(1);
		spy.mockRestore();
	});

	it('cleans up when the stability wait throws', async () => {
		stability.mockImplementation(() => Promise.reject(new Error('never settled')));
		const { renderer, containers } = setup();

		await expect(renderer.render('Note.md')).rejects.toThrow('never settled');
		expect(obsidian.Component.unloaded).toBe(1);
		expect(containers[0]?.detached).toBe(1);
	});

	it('leaves a successful render for the caller to release', async () => {
		const { renderer, containers } = setup();
		const note = await renderer.render('Note.md');
		expect(obsidian.Component.unloaded).toBe(0);
		expect(containers[0]?.detached).toBe(0);
		renderer.release(note);
		expect(obsidian.Component.unloaded).toBe(1);
	});
});
