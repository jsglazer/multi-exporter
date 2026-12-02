import type { PageStamp } from '../core/page-numbering';

/**
 * Every script the paged.js backend injects into the preview webview, as source text.
 *
 * Split out of `pagedjs-backend.ts` so the host logic (watchdog, recovery, printing) and the
 * guest code it ships across the process boundary can be read, and tested, apart. Nothing
 * here runs in the plugin's own realm: each export is either a string or a function that
 * builds one. `tests/guest-scripts.test.ts` parses every one of them.
 */

/** Marks the document root once the polyfill has been injected, so it happens once. */
export const READY_FLAG = '__mxPagedReady';

/* ----------------------------------------------------------- guest-page scripts -- */

/**
 * Everything below runs inside the webview's own renderer, injected as source text.
 *
 * They are strings rather than imported functions because they execute in a different
 * JavaScript realm: nothing in the plugin bundle exists there.
 */

export function bootstrapScript(pagedJsSource: string): string {
	return `(() => {
	document.open();
	document.write('<!doctype html><html><head><meta charset="utf-8"><style id="mx-chrome" media="screen"></style><style id="mx-math"></style></head><body></body></html>');
	document.close();
	${NAVIGATION_GUARD};
	// Drive paged.js's render queue from a timer instead of the compositor.
	//
	// paged.js paginates through a Queue whose run loop calls this.tick.call(window, ...) with
	// tick = requestAnimationFrame. Chromium does not fire rAF in a WebContents it considers
	// hidden — and a bulk export deliberately runs its webview off-screen, where the guest is
	// exactly that. The queue then never dequeues: no pages, no error, no timeout, forever.
	// It is why a single-note export worked (its webview lives in a visible modal) while a
	// folder export hung on the first note every time.
	//
	// Shimmed here, before paged.js is even loaded, because the Queue captures the reference
	// when it is constructed. A timer keeps pagination independent of whether anything is being
	// painted, which is the only sane basis for an off-screen paginator.
	window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(Date.now()), 0);
	window.cancelAnimationFrame = (handle) => window.clearTimeout(handle);
	// auto:false — the polyfill must not start chunking the moment it loads; the host
	// decides when to paginate, and paginates again in place on every edit.
	window.PagedConfig = { auto: false };
	const script = document.createElement('script');
	script.textContent = ${JSON.stringify(pagedJsSource)};
	document.head.appendChild(script);
	window.${READY_FLAG} = true;
	return true;
})()`;
}

/**
 * Keep the preview from navigating away from itself.
 *
 * Links stay real `href`s — Chromium carries them into the PDF as clickable annotations, which
 * is worth keeping — but a click on one inside the preview must not turn the guest into a web
 * browser pointed at whatever the note linked to. Capture-phase, on the window, so nothing in
 * the note's own markup can stop it first; and installed after `document.open()`, which
 * throws away every listener registered before it.
 */
export const NAVIGATION_GUARD = `(() => {
	const block = (event) => {
		const target = event.target;
		const link = target && target.closest ? target.closest('a[href], area[href]') : null;
		if (link || event.type === 'submit') event.preventDefault();
	};
	for (const type of ['click', 'auxclick', 'submit']) window.addEventListener(type, block, true);
	window.open = () => null;
	return true;
})()`;

/**
 * Hand the document to the guest **once** per pagination.
 *
 * The serialised note carries every image inline as a data URI, so it can run to many
 * megabytes. Embedding it in the paginate script meant a fit-to-pages search sent the whole
 * thing across the process boundary again on every attempt — up to `MAX_FIT_ATTEMPTS` times
 * — when only the scale CSS changed. Staged here, each attempt sends a few hundred bytes.
 */
export function stageSourceScript(html: string, mathCss: string): string {
	return `(() => {
	window.__mxStagedHtml = ${JSON.stringify(html)};
	window.__mxStagedMathCss = ${JSON.stringify(mathCss)};
	return true;
})()`;
}

/**
 * Re-paginate **in place**. The container is never recreated between edits — that is what
 * keeps margin, stylesheet and header changes visible without a round trip, and what keeps
 * the preview identical to the export.
 *
 * The profile stylesheet goes to **paged.js's polisher**, not into a `<style>` element.
 * Only the polisher parses `@page`: it is what turns the profile's page size, margins,
 * margin boxes and counters into page geometry and furniture. A plain `<style>` leaves the
 * browser to ignore every `@page` rule, and pagination then silently falls back to the
 * polyfill's built-in 8.5×11in default with no headers or footers at all.
 */
export function paginateScript(css: string, previewChrome: boolean): string {
	return `(async () => {
	${PIN_TABLE_COLUMN_WIDTHS}
	${AFTER_PARSED_INSTRUMENT}
	// Each run builds a fresh Previewer, so the previous one's polisher output has to go
	// with it — otherwise every refresh leaves another copy of the page rules in the head
	// and the oldest one keeps winning ties.
	const previous = window.__mxPreviewer;
	if (previous) {
		try { previous.polisher.destroy(); } catch (error) { /* already gone */ }
		try { previous.chunker.destroy(); } catch (error) { /* already gone */ }
	}
	document.querySelectorAll('style[data-pagedjs-inserted-styles]').forEach((element) => element.remove());

	document.documentElement.classList.toggle('mx-preview-mode', ${previewChrome ? 'true' : 'false'});
	document.getElementById('mx-chrome').textContent = ${JSON.stringify(PREVIEW_CHROME_CSS)};
	// MathJax's own generated stylesheet, fonts inlined. An ordinary document stylesheet, not
	// one of the sheets handed to the polisher: it holds no @page rules, so the polisher would
	// gain nothing from parsing a megabyte of base64, and paged.js only ever collects document
	// styles itself when it is given none — which never happens here.
	document.getElementById('mx-math').textContent = window.__mxStagedMathCss || '';
	document.documentElement.style.removeProperty('--mx-preview-scale');

	// Stage markers, for the watchdog to read back if this never returns.
	//
	// paged.js does a great deal before it lays out a single page — parses the stylesheet with
	// csstree, walks the content, runs every handler's beforeParsed and afterParsed hooks,
	// waits on fonts — and all of it is invisible from out here. A stall with zero pages could
	// be any of those, and without a marker the only honest report is "it stopped". These cost
	// nothing and turn that into a phase.
	window.__mxStage = 'clearing';
	document.body.innerHTML = '';
	const source = document.createElement('div');
	window.__mxStage = 'building-source';
	source.innerHTML = window.__mxStagedHtml || '';
	window.__mxSourceElements = source.querySelectorAll('*').length;
	window.__mxStage = 'sizing-table-columns';
	pinTableColumnWidths(source);
	window.__mxStage = 'creating-previewer';
	const previewer = new window.Paged.Previewer();
	window.__mxPreviewer = previewer;
	// The chunker emits these as it goes; the last one recorded is how far it got.
	previewer.on('rendering', () => { window.__mxStage = 'rendering'; });
	previewer.on('page', () => { window.__mxStage = 'laying-out-page'; });
	previewer.on('rendered', () => { window.__mxStage = 'rendered'; });
	instrumentAfterParsed(previewer);
	window.__mxStage = 'preview-called';
	await previewer.preview(source, [{ 'mx-profile.css': ${JSON.stringify(css)} }], document.body);
	window.__mxStage = 'done';
	return true;
})()`;
}

/**
 * Preview-only chrome: a backdrop, a shadow under each sheet, and the fit-to-width scale.
 *
 * `media="screen"` on its `<style>` keeps paged.js from ever collecting it as a document
 * stylesheet, and the `.mx-preview-mode` class is off during an export, so none of this can
 * reach the PDF — which matters because the export prints with `printBackground: true`.
 */
const PREVIEW_CHROME_CSS = `html.mx-preview-mode { background: #4b4e52; }
html.mx-preview-mode body { background: transparent; margin: 0; }
html.mx-preview-mode .pagedjs_pages {
	transform: scale(var(--mx-preview-scale, 1));
	transform-origin: top center;
	padding: 16px 0;
}
html.mx-preview-mode .pagedjs_page {
	background: #fff;
	margin: 0 auto 16px;
	box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
}`;

/**
 * Scale the page stack down until a full page fits the preview's width.
 *
 * A Letter page is 816px at 96dpi and the preview pane is routinely narrower, so without
 * this the sheet is simply cut off at the right edge — the page is there, but only part of
 * it can be seen. Never scales up: 1 is the ceiling.
 */
export const FIT_PREVIEW_SCRIPT = `(() => {
	const page = document.querySelector('.pagedjs_page');
	const stack = document.querySelector('.pagedjs_pages');
	if (!page || !stack) return false;
	const fit = () => {
		stack.style.height = '';
		const available = document.documentElement.clientWidth - 24;
		const width = page.getBoundingClientRect().width / (window.__mxPreviewScale || 1);
		if (!width || !available) return;
		const scale = Math.min(1, available / width);
		window.__mxPreviewScale = scale;
		document.documentElement.style.setProperty('--mx-preview-scale', String(scale));
		// The stack keeps its unscaled height after a transform, leaving dead space below
		// the last page; trimming it keeps the scrollbar honest.
		stack.style.height = (stack.scrollHeight * scale) + 'px';
	};
	fit();
	if (!window.__mxFitBound) {
		window.__mxFitBound = true;
		window.addEventListener('resize', () => {
			const current = document.querySelector('.pagedjs_page');
			if (current) fit();
		});
	}
	return true;
})()`;

/**
 * Write each page's numbering onto the page itself.
 *
 * Every page gets an explicit value for both counters and `counter-increment: none`, so what a
 * page reads is a fact about that page and not a consequence of the ones before it. Leaning on
 * counter *scope* instead — one reset per note, carried across the pages that follow — was
 * tried and produced correct restart pages separated by nonsense; `core/page-numbering.ts`
 * records the measurements.
 *
 * Set inline rather than through a stylesheet so nothing has to be cleaned up between runs:
 * every pagination rebuilds the page elements from scratch.
 */
export function numberingScript(stamps: readonly PageStamp[]): string {
	return `(() => {
	const pages = Array.from(document.querySelectorAll('.pagedjs_page'));
	for (const stamp of ${JSON.stringify(stamps)}) {
		const page = pages[stamp.pageIndex];
		if (!page) continue;
		page.style.counterReset = 'page ' + stamp.number + ' pages ' + stamp.total;
		page.style.counterIncrement = 'none';
	}
	return true;
})()`;
}

/** How long the stall diagnostic may take before it is abandoned. */
export const STALL_SNAPSHOT_TIMEOUT_MS = 3000;

/** What the paginator had managed to lay out when it stopped making progress. */
export interface StallSnapshot {
	pageCount: number;
	/** Characters on the last page. Zero means it stalled before laying anything down. */
	lastPageChars: number;
	/** The last element placed on the last page — the thing it got stuck *after*. */
	lastElement: string | null;
	/** The element queued behind it, which is usually the one it cannot fit. */
	nextElement: string | null;
	/** How far the paginate script got before it stopped answering. */
	stage: string | null;
	/** Elements in the document being paginated — a size check, not a diagnosis. */
	sourceElements: number | null;
	/** Whether paged.js reached the point of building its page container. */
	pagesAreaBuilt: boolean;
	/** Font faces the document is still waiting on; a stuck one blocks layout entirely. */
	fontsPending: number;
	/** Each pre-layout handler by name, and whether it finished. */
	hooks: Record<string, string> | null;
}

/**
 * Name the element pagination died on.
 *
 * A page count says *that* something is wrong; this says *what*. The last element placed and
 * the one queued behind it are almost always the answer — an image or a code block taller than
 * the page box, a table row that cannot be split — and without them a stall report is a number
 * the user can do nothing with. Sizes are included because "taller than the page" is the whole
 * diagnosis in most cases.
 */
export const STALL_SNAPSHOT_SCRIPT = `(() => {
	const describe = (element) => {
		if (!element) return null;
		const tag = element.tagName ? element.tagName.toLowerCase() : '?';
		const name = typeof element.className === 'string' && element.className.trim()
			? '.' + element.className.trim().split(/\\s+/).join('.')
			: '';
		const rect = element.getBoundingClientRect();
		const text = (element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
		return tag + name + ' [' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ']' + (text ? ' — "' + text + '"' : '');
	};
	const pages = Array.from(document.querySelectorAll('.pagedjs_page'));
	const last = pages[pages.length - 1];
	const content = last ? last.querySelector('.pagedjs_page_content') : null;
	const placed = content ? content.querySelector(':scope > *:last-child') : null;
	let fontsPending = 0;
	try {
		document.fonts.forEach((face) => { if (face.status !== 'loaded' && face.status !== 'error') fontsPending++; });
	} catch (error) { /* no font manager in this guest */ }
	return {
		pageCount: pages.length,
		lastPageChars: content ? (content.textContent || '').trim().length : 0,
		lastElement: describe(placed),
		nextElement: describe(placed ? placed.nextElementSibling : null),
		stage: window.__mxStage || null,
		sourceElements: typeof window.__mxSourceElements === 'number' ? window.__mxSourceElements : null,
		pagesAreaBuilt: Boolean(document.querySelector('.pagedjs_pages')),
		fontsPending: fontsPending,
		hooks: window.__mxHooks || null,
	};
})()`;

/**
 * Label each `afterParsed` hook so a stall inside one can be attributed to a handler.
 *
 * paged.js does a dozen passes over the parsed document before it lays out a single page —
 * page rules, break rules, counters, lists, sibling combinators, footnotes, named strings —
 * and every one of them is an anonymous bound method inside a single hook. When the whole
 * phase hangs, "afterParsed" is as much as anything outside can say, which is not enough to
 * act on.
 *
 * Two facts make the attribution exact. `Handler`'s constructor registers `this[name].bind(this)`
 * for every hook it implements, walking `registeredHandlers` in order; and paged.js exports
 * that list. Filtering it by the same predicate the constructor uses reproduces the
 * registration order exactly, so hook *i* belongs to handler *i*.
 *
 * The handlers are instrumented on the Previewer's chunker, which exists as soon as the
 * Previewer is constructed — before `preview()` is called and long before anything hangs.
 */
/**
 * Pin narrow table columns to a content-fitted width, in `ch`, and leave the rest unset.
 *
 * `table-layout: fixed` (see `core/page-css.ts`) needs a definite width to divide among
 * columns that carry none of their own, and — now that `repeat-table-thead.patch` gives every
 * page fragment the same header row — every fragment's "first row" is identical, so with no
 * explicit widths fixed layout would divide every column dead equally on every page. That is
 * consistent, but wrong for a table with one long prose column next to several short ones: a
 * pure ratio of natural widths was tried and measured "Imp" or "Page" as a sliver next to
 * "Unit — can you do this cold?", because a straight percentage split has no notion of "give
 * this column what it actually needs, first" the way the browser's own auto layout does —
 * measuring more precisely never fixes that, the model itself is wrong for this shape.
 *
 * `ch` sidesteps measurement entirely: a "0"-character's width in whatever font is actually
 * active *at render time*, which is exactly what a column needs to fit its longest content
 * without needing to know the font in advance or attach anything to a live document to check.
 * Only columns short enough to plausibly be a label or a number get a width at all — under
 * fixed layout, a column with none divides whatever is left over, so the one genuinely wide
 * column (usually exactly one) ends up with all of it.
 *
 * A table whose rows don't all have the same cell count — colspan, rowspan, anything
 * irregular — is left alone entirely rather than partially pinned: fixed layout's equal
 * division is a safe fallback for a shape this cannot reason about.
 */
const NARROW_COLUMN_MAX_CHARS = 20;

const PIN_TABLE_COLUMN_WIDTHS = `const pinTableColumnWidths = (root) => {
	const tables = Array.from(root.querySelectorAll('table'));
	tables.forEach((table) => {
		const rows = Array.from(table.rows);
		if (rows.length === 0) return;
		const columnCount = rows[0].cells.length;
		if (columnCount === 0 || rows.some((row) => row.cells.length !== columnCount)) return;
		const maxChars = new Array(columnCount).fill(0);
		rows.forEach((row) => {
			Array.from(row.cells).forEach((cell, index) => {
				const length = (cell.textContent || '').trim().length;
				if (length > maxChars[index]) maxChars[index] = length;
			});
		});
		maxChars.forEach((chars, index) => {
			if (chars === 0 || chars > ${NARROW_COLUMN_MAX_CHARS}) return;
			const width = (chars + 2) + 'ch';
			rows.forEach((row) => {
				const cell = row.cells[index];
				if (cell) cell.style.width = width;
			});
		});
	});
};`;

const AFTER_PARSED_INSTRUMENT = `const instrumentAfterParsed = (previewer) => {
	try {
		const hook = previewer.chunker && previewer.chunker.hooks && previewer.chunker.hooks.afterParsed;
		if (!hook || !Array.isArray(hook.hooks)) return;
		const names = (window.Paged.registeredHandlers || [])
			.filter((handler) => handler.prototype && 'afterParsed' in handler.prototype)
			.map((handler) => handler.name || 'anonymous');
		window.__mxHooks = {};
		hook.hooks = hook.hooks.map((task, index) => {
			const label = names[index] || ('handler-' + index);
			return function () {
				window.__mxHooks[label] = 'running';
				let result;
				try {
					result = task.apply(this, arguments);
				} catch (error) {
					window.__mxHooks[label] = 'threw: ' + error.message;
					throw error;
				}
				if (result && typeof result.then === 'function') {
					return result.then(
						(value) => { window.__mxHooks[label] = 'done'; return value; },
						(error) => { window.__mxHooks[label] = 'rejected: ' + error.message; throw error; },
					);
				}
				window.__mxHooks[label] = 'done';
				return result;
			};
		});
	} catch (error) {
		// Instrumentation must never be the reason an export fails.
		window.__mxHooks = { instrumentation: 'failed: ' + error.message };
	}
};`;

/** Just the page count — the watchdog's heartbeat, kept as cheap as possible. */
export const PAGE_COUNT_SCRIPT = `document.querySelectorAll('.pagedjs_page').length`;

/** Read paged.js's page map back out: page count plus every heading's landing page. */
export const PAGE_MAP_SCRIPT = `(() => {
	const pages = Array.from(document.querySelectorAll('.pagedjs_page'));
	const headings = [];
	pages.forEach((page, pageIndex) => {
		page.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((element) => {
			// paged.js splits an element across pages by cloning it; only the first copy is
			// a real heading occurrence, and the clones carry data-split-from.
			if (element.hasAttribute('data-split-from')) return;
			const title = (element.textContent || '').replace(/\\s+/g, ' ').trim();
			if (!title) return;
			headings.push({ level: Number(element.tagName.substring(1)), title, pageIndex });
		});
	});
	return { pageCount: pages.length, headings };
})()`;

export interface PageDiagnostics {
	/** The guest's own viewport. Too short here means the container never got a real box. */
	viewport: { width: number; height: number };
	/** Characters of text on each page, in order. A run of zeroes is the symptom. */
	pageChars: number[];
	/** Elements measured larger than the page's content box. */
	oversized: { tag: string; className: string; width: number; height: number }[];
	/** The content box every element above was measured against. */
	contentBox: { width: number; height: number } | null;
}

/**
 * Per-page text volume plus anything too big for the page's content box.
 *
 * Measured against `.pagedjs_page_content` rather than the sheet, because that box is what
 * an element actually has to fit inside once the margins are taken out.
 */
export const DIAGNOSTIC_SCRIPT = `(() => {
	const pages = Array.from(document.querySelectorAll('.pagedjs_page'));
	const pageChars = pages.map((page) => (page.textContent || '').trim().length);
	const box = document.querySelector('.pagedjs_page_content');
	const contentBox = box ? { width: box.clientWidth, height: box.clientHeight } : null;
	const oversized = [];
	if (contentBox && contentBox.width > 0) {
		const seen = new Set();
		document.querySelectorAll('.pagedjs_page_content *').forEach((element) => {
			if (element.children.length > 0) return;
			const rect = element.getBoundingClientRect();
			if (rect.width <= contentBox.width + 1 && rect.height <= contentBox.height + 1) return;
			const key = element.tagName + ':' + element.className + ':' + Math.round(rect.width) + 'x' + Math.round(rect.height);
			if (seen.has(key)) return;
			seen.add(key);
			oversized.push({
				tag: element.tagName.toLowerCase(),
				className: String(element.className || ''),
				width: Math.round(rect.width),
				height: Math.round(rect.height),
			});
		});
	}
	return {
		viewport: { width: window.innerWidth, height: window.innerHeight },
		pageChars,
		oversized: oversized.slice(0, 20),
		contentBox,
	};
})()`;

/** First page index of each `.mx-document` section, in document order. */
export const DOCUMENT_START_PAGES_SCRIPT = `(() => {
	const pages = Array.from(document.querySelectorAll('.pagedjs_page'));
	const starts = new Map();
	pages.forEach((page, pageIndex) => {
		page.querySelectorAll('.mx-document').forEach((section) => {
			const index = Number(section.getAttribute('data-mx-index'));
			if (Number.isInteger(index) && !starts.has(index)) starts.set(index, pageIndex);
		});
	});
	const max = starts.size === 0 ? -1 : Math.max(...starts.keys());
	const out = [];
	for (let i = 0; i <= max; i++) out.push(starts.has(i) ? starts.get(i) : 0);
	return out;
})()`;
