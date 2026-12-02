import { Component, MarkdownRenderer, TFile } from 'obsidian';
import type { App } from 'obsidian';
import { isExcalidrawNote } from '../core/excalidraw';
import type { DocumentRenderer, RenderedNote } from '../core/pipeline';
import { waitForDomStability } from './dom-stability';
import { renderExcalidrawBoard } from './excalidraw-render';
import { decorateOutline, prepareOutlinerExport } from './virtual-outliner';
import type { OutlinerExport } from './virtual-outliner';

/**
 * Rendering a note to DOM with Obsidian's own renderer.
 *
 * This is the whole reason the plugin exists: Pandoc parses markdown text and so can never
 * see DataviewJS output, and Obsidian's own export does not paginate. Rendering through
 * `MarkdownRenderer` means every plugin that contributes to a rendered note — Dataview,
 * Datacore, Mermaid, callouts, `md-annotation` gutters — contributes to the export too.
 */

const RENDER_HOST_CLASS = 'mx-render-host';

export class ObsidianDocumentRenderer implements DocumentRenderer {
	private readonly components = new WeakMap<object, Component>();

	constructor(
		private readonly app: App,
		private readonly host: HTMLElement,
	) {}

	async render(sourcePath: string): Promise<RenderedNote> {
		const file = this.app.vault.getAbstractFileByPath(sourcePath);
		if (!(file instanceof TFile)) throw new Error(`Not a note: ${sourcePath}`);

		const container = this.host.createDiv({ cls: RENDER_HOST_CLASS });
		const component = new Component();
		component.load();

		// A render that throws — a plugin's post-processor, an Excalidraw board that will not
		// draw, a stability wait that never settles — happens before the pipeline has a note to
		// `release`. Without this, the component (and every child Dataview registered on it)
		// stayed loaded and the half-rendered container stayed in the render host for the rest
		// of the session, re-rendering reactively in the background.
		let outline: OutlinerExport | null = null;
		const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
		try {
			if (isExcalidrawNote(file.path, frontmatter)) {
				// An .excalidraw.md file's own markdown is just the plugin's save-format scaffold;
				// the canvas it actually draws is rendered by Excalidraw's own API instead. See
				// `core/excalidraw.ts` for why this note type needs its own path.
				await renderExcalidrawBoard(this.app, file, container, component, new Set([sourcePath]));
			} else {
				const markdown = await this.app.vault.cachedRead(file);
				// A note outlined with `virtual-outliner` renders the outliner's version of its
				// text, and is numbered and styled once the render has settled.
				outline = prepareOutlinerExport(this.app, sourcePath, markdown);
				await MarkdownRenderer.render(this.app, outline?.markdown ?? markdown, container, sourcePath, component);
			}
			// Dataview and Datacore render asynchronously and reactively, so the DOM is not
			// finished when `render` resolves. Poll for stability rather than sleeping a fixed
			// two seconds: a plain note settles in one poll, and a slow one is still correct.
			await waitForDomStability(container);
			if (outline !== null) decorateOutline(outline, container, sourcePath);
		} catch (error) {
			component.unload();
			container.detach();
			throw error;
		}

		const cssClasses = normalizeCssClasses(frontmatter?.['cssclasses'] ?? frontmatter?.['cssclass']);
		const note: RenderedNote = {
			sourcePath,
			title: file.basename,
			root: container,
			...(cssClasses.length === 0 ? {} : { cssClasses }),
		};
		this.components.set(note, component);
		return note;
	}

	release(note: RenderedNote): void {
		const component = this.components.get(note);
		if (component !== undefined) {
			component.unload();
			this.components.delete(note);
		}
		const root = note.root as unknown as HTMLElement;
		root.detach?.();
	}
}

/**
 * `cssclasses` frontmatter, however the user wrote it: a single string, a list of strings, or
 * a string with more than one class in it — Obsidian's own reading view accepts all three.
 */
export function normalizeCssClasses(value: unknown): string[] {
	const entries = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
	const classes: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== 'string') continue;
		for (const token of entry.split(/\s+/)) {
			if (token !== '') classes.push(token);
		}
	}
	return classes;
}
