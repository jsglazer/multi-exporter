import PAGEDJS_SOURCE from 'vendor-text:vendor/pagedjs/paged.polyfill.js';
import { createPreviewWebview, isGuestGoneError, PREVIEW_PARTITION } from '../adapter/obsidian-internals';
import type { PreviewWebview } from '../adapter/obsidian-internals';
import { ExportCancelled } from '../core/backend';
import type {
	ExportBackend,
	ExportRequest,
	ExportResult,
	PaginateRequest,
	PaginateResult,
	RenderedDocument,
} from '../core/backend';
import { planPerNoteNumbering } from '../core/page-numbering';
import { PAGEDJS_BACKEND_ID } from '../core/profiles';
import {
	clampPagesTall,
	clampPagesWide,
	contentScaleCss,
	layoutZoom,
	MAX_FIT_ATTEMPTS,
	nextContentScale,
} from '../core/fit-pages';
import { fitScaleScript } from './fit-scale';
import { mathJaxCss } from './mathjax';
import {
	READY_FLAG,
	DIAGNOSTIC_SCRIPT,
	DOCUMENT_START_PAGES_SCRIPT,
	FIT_PREVIEW_SCRIPT,
	PAGE_COUNT_SCRIPT,
	PAGE_MAP_SCRIPT,
	STALL_SNAPSHOT_SCRIPT,
	STALL_SNAPSHOT_TIMEOUT_MS,
	bootstrapScript,
	numberingScript,
	paginateScript,
	stageSourceScript,
} from './guest-scripts';
import type { PageDiagnostics, StallSnapshot } from './guest-scripts';
import type { PageConfig, PageNumbering } from '../core/types';

/**
 * The one real backend: paged.js pagination inside a `<webview>`, printed with
 * `printToPDF`.
 *
 * The whole design turns on one property: **the preview is the output**. There is a single
 * paginated DOM, the preview shows it, and the export prints that same already-paginated
 * container at zero margins — so the preview cannot drift from the PDF, because it is the
 * PDF. Creating a fresh container at export time would force a second pagination pass and
 * reintroduce exactly the drift this exists to eliminate.
 *
 * Pagination runs in the webview's own renderer process, so it blocks the webview and not
 * Obsidian's main thread. Measured at roughly 17ms per page and linear, which is why there
 * is no page-window pagination here: a 163-page document paginates in about 2.7 seconds,
 * and windowing would buy nothing for real cost.
 */


/** How often the pagination watchdog asks the guest how many pages it has built. */
const PAGINATION_POLL_MS = 1000;

/**
 * How long pagination may produce no new page before it is called stuck.
 *
 * Generous on purpose: a single page of a heavy Dataview table is slow, and killing a working
 * export is worse than waiting. Measured pagination is ~17ms per page, so a minute and a half
 * without one is not slowness.
 */
const PAGINATION_STALL_MS = 90000;

/**
 * Pages past which pagination is runaway rather than long.
 *
 * A 163-page document is a real one; five thousand is not a document, it is a break rule
 * pushing the same content forward and generating a page each time.
 */
const RUNAWAY_PAGE_CEILING = 5000;

/** Below this the body text is no longer readable, so a fit is not worth having. */
const MIN_PRINT_SCALE = 0.4;

/**
 * Keep a print scale inside Chromium's range, and inside a sane one.
 *
 * `printToPDF` accepts 0.1 to 2 and rejects anything outside it outright. A profile whose
 * `printScale` is a stray string, a zero or a negative number is a settings file someone
 * hand-edited — not a reason to fail an export — so it lands on 1 rather than throwing.
 */
function clampScale(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 1;
	return Math.min(2, Math.max(MIN_PRINT_SCALE, value));
}

export class PagedJsWebviewBackend implements ExportBackend {
	readonly id = PAGEDJS_BACKEND_ID;
	readonly label = 'paged.js (webview)';

	private webview: PreviewWebview | null = null;
	private disposed = false;
	/** The page config the container was last paginated against, for `printPreview`'s orientation. */
	private lastPage: PageConfig | null = null;

	constructor(private readonly host: HTMLElement) {}

	/**
	 * The single container, created once and reused for every note in a bulk export.
	 *
	 * Never N webviews: each one owns a renderer process, and a 200-note folder export that
	 * creates 200 of them will take the machine with it.
	 */
	private container(): PreviewWebview {
		if (this.disposed) throw new Error('Backend disposed.');
		this.webview ??= createPreviewWebview(this.host, PREVIEW_PARTITION);
		return this.webview;
	}

	/**
	 * Throw the guest away so the next call builds a fresh one.
	 *
	 * Distinct from `dispose()`, which retires the backend for good. Destroying the webview
	 * without also dropping the reference leaves `container()` handing back a dead object, and
	 * every later call fails with "The preview webview has been destroyed" — turning one
	 * recoverable failure into a permanently broken modal.
	 */
	private resetGuest(): void {
		this.webview?.destroy();
		this.webview = null;
	}

	/** Keep the container off-screen (never `display: none`) while a bulk export runs. */
	setOffscreen(offscreen: boolean): void {
		this.webview?.setOffscreen(offscreen);
	}

	async paginate(request: PaginateRequest): Promise<PaginateResult> {
		this.lastPage = request.page;
		return await this.withGuestRecovery('the preview', async () => {
			const webview = this.container();
			await this.ensurePolyfill(webview);
			const map = await this.paginateToTarget(webview, request.html, request.css, request.page, true);
			// Before anything measures or scales: the preview must show the same numbering the
			// PDF will carry, or the one guarantee this plugin makes is broken.
			await this.applyNumbering(webview, request.page.pageNumbering, map.pageCount);
			// Diagnostics first: they measure with `getBoundingClientRect`, which the fit
			// transform below would scale out from under them.
			await this.reportOverflow(webview);
			// Fitting happens last and only in preview mode: it is a `transform` on the page
			// stack, and a transform is the last thing that may exist when printing.
			await webview.run<boolean>(FIT_PREVIEW_SCRIPT);
			return map;
		});
	}

	/**
	 * Run something against the guest; if the guest *died*, build a new one and try once.
	 *
	 * A `<webview>`'s guest is a separate renderer process and it can go away underneath a
	 * call in flight — it is destroyed while a script is running, or it crashes outright.
	 * Every later call then rejects with a message about a disposed frame or a destroyed
	 * WebContents: the preview reports a failure a fresh webview would not have had, and stays
	 * broken until the modal is closed and reopened. Rebuilding is cheap — the polyfill is
	 * re-injected on demand — so the transient case heals itself.
	 *
	 * A second failure of the same kind is *not* transient: the content itself is killing the
	 * renderer, and no third attempt will change that.
	 *
	 * What must **not** reach here is an ordinary exception thrown by the injected script.
	 * Electron wraps those in the same `GUEST_VIEW_MANAGER_CALL` framing as a dead guest, and
	 * treating the framing as the signal made every paged.js error look like a crashed process:
	 * a healthy webview was destroyed, the work re-run, the identical error hit again, and the
	 * user told the process had died twice. `isGuestGoneError` matches the death itself now,
	 * never the wrapper.
	 */
	private async withGuestRecovery<T>(subject: string, action: () => Promise<T>): Promise<T> {
		try {
			return await action();
		} catch (error) {
			if (this.disposed || !isGuestGoneError(error)) throw error;
			console.warn('[multi-exporter] the preview webview died during %s; rebuilding it and retrying once.', subject, error);
			this.resetGuest();
			try {
				return await action();
			} catch (retryError) {
				if (!isGuestGoneError(retryError)) throw retryError;
				// `cause` is deliberately not used: the bundle targets ES2018, where the two-argument
				// Error constructor is not declared, so the original message is carried in the text
				// instead of being dropped.
				throw new Error(
					`The preview's renderer process died while paginating ${subject}, twice — a fresh one did not ` +
						'survive either, so the content itself is what is killing it. A very large image or an ' +
						'enormous note is the usual cause; try the export again with that note excluded. ' +
						`(Electron said: ${retryError instanceof Error ? retryError.message : String(retryError)})`,
				);
			}
		}
	}

	async export(request: ExportRequest): Promise<ExportResult> {
		return await this.withGuestRecovery('the export', () => this.exportOnce(request));
	}

	/**
	 * Send the already-paginated preview to the OS print dialog, instead of writing a PDF file.
	 *
	 * Reuses the same container `export()` prints — there is no second render path, for the
	 * same reason `export()` never recreates it: the preview is the output. Only callable once
	 * something has actually been paginated into it.
	 */
	printPreview(): void {
		if (this.webview === null) throw new Error('Nothing has been paginated yet — refresh the preview first.');
		this.webview.print({
			printBackground: true,
			landscape: this.lastPage?.orientation === 'landscape',
			margins: { marginType: 'none' },
		});
	}

	private async exportOnce(request: ExportRequest): Promise<ExportResult> {
		const webview = this.container();
		const cancelled = (): boolean => request.isCancelled?.() === true;
		if (cancelled()) throw new ExportCancelled();

		await this.ensurePolyfill(webview);

		// Merged export is one document: the notes are concatenated *before* pagination, so
		// page numbering is continuous and running heads carry across note boundaries by
		// construction rather than by stitching PDFs together afterwards.
		const html = wrapDocumentSections(request.documents);

		request.onProgress?.(0.1, 'Paginating');
		// `false`: no preview chrome and no fit transform, so what Chromium prints is the
		// page boxes alone — `printBackground` would otherwise paint the preview's backdrop
		// across every page.
		const map = await this.paginateToTarget(
			webview,
			html,
			request.css,
			request.profile.page,
			false,
			request.isCancelled,
		);
		if (cancelled()) throw new ExportCancelled();

		const documentStartPages = await webview.run<number[]>(DOCUMENT_START_PAGES_SCRIPT);

		await this.applyNumbering(webview, request.profile.page.pageNumbering, map.pageCount, documentStartPages);
		if (cancelled()) throw new ExportCancelled();

		request.onProgress?.(0.7, 'Printing');
		const scale = await this.resolveScale(webview, request.profile.page);
		const pdf = await webview.printToPdf({
			printBackground: true,
			// The furniture is already elements in the paginated DOM, so Chromium is asked
			// to print exactly what is on screen: CSS page size, zero margins, no header or
			// footer template. Its template API could not express this furniture anyway.
			preferCSSPageSize: true,
			margins: { marginType: 'none' },
			landscape: request.profile.page.orientation === 'landscape',
			scale,
		});
		if (cancelled()) throw new ExportCancelled();

		request.onProgress?.(0.85, 'Building outline');
		return { pdf, pageCount: map.pageCount, headings: map.headings, documentStartPages };
	}

	/**
	 * Paginate, and keep paginating until the document fits the page target.
	 *
	 * With no target — the ordinary case, and every case before this existed — it is one
	 * pagination and one page map, exactly as it was. With one, it is a bounded search: the
	 * page count is a fact about the laid-out document and cannot be predicted from the
	 * source, so the only way to hit a number of pages is to lay it out, count, lay it out
	 * smaller, and count again. `core/fit-pages.ts` owns the arithmetic and the bounds; this
	 * owns the guest.
	 *
	 * The preview runs the identical loop, because the preview is the output. A preview that
	 * skipped it would show the eleven pages the export is about to turn into eight.
	 *
	 * A target that cannot be met inside the scale floor is reported to the console and the
	 * export finishes at the floor: a readable document of the wrong length beats an
	 * unreadable one of the right length, and failing the export outright over a page count
	 * would be worse than either.
	 */
	private async paginateToTarget(
		webview: PreviewWebview,
		html: string,
		css: string,
		page: PageConfig,
		previewChrome: boolean,
		isCancelled?: () => boolean,
	): Promise<PaginateResult> {
		// Hoisted out of the loop: it parses the document and inlines fonts, and it is the same
		// answer every attempt — the maths does not change when the flow is laid out smaller.
		const mathCss = await mathJaxCss(html);
		// Sent once; every attempt below re-reads it from the guest instead of carrying it again.
		await webview.run<boolean>(stageSourceScript(html, mathCss));
		const layOut = async (scale: number): Promise<PaginateResult> => {
			await this.runPagination(webview, paginateScript(css + contentScaleCss(scale), previewChrome), isCancelled);
			return await this.readPageMap(webview);
		};

		// The zoom slider's scale, or 1 while fitting owns it — see `layoutZoom`.
		let scale = layoutZoom(page);
		let map = await layOut(scale);
		const target = page.fitToPage === true ? clampPagesTall(page.fitPagesTall) : 0;
		if (target === 0) return map;

		for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt++) {
			const next = nextContentScale(scale, map.pageCount, target);
			if (next === null) break;
			scale = next;
			map = await layOut(scale);
		}
		if (map.pageCount > target) {
			console.warn(
				'[multi-exporter] fit to %d page(s) was not reached: %d pages at content scale %s. ' +
					'Something in the document will not lay out any smaller.',
				target,
				map.pageCount,
				scale,
			);
		}
		return map;
	}

	/**
	 * Paginate, watching it.
	 *
	 * Pagination is one `executeJavaScript` call that can take a while and, when something
	 * goes wrong inside the paginator, never returns at all. Awaiting it bare — which is what
	 * this used to do — makes that failure invisible and inescapable: no error, no timeout,
	 * and the export modal's Cancel button does nothing, because `isCancelled` is only ever
	 * read *between* stages. A merged export that stops at "Paginating" then stays there
	 * forever is that gap, not a mystery.
	 *
	 * So the call is raced against a poll of the guest's own page count, which is the one
	 * number that says what the paginator is actually doing:
	 *
	 * - **climbing past any plausible length** — the paginator is generating pages it will
	 *   never stop generating, usually because a break rule keeps pushing the same content
	 *   forward. Named as runaway rather than reported as a timeout.
	 * - **not moving for a long time** — stuck laying out a single page.
	 * - **not answering the poll at all** — the guest is locked synchronously, which the stall
	 *   branch catches too, since the count cannot change either.
	 *
	 * Any of the three destroys the webview. That is deliberate: the runaway work is happening
	 * in another process, and letting go of the promise would leave it burning a core until
	 * Obsidian quits. `withGuestRecovery` builds a fresh one on the next attempt.
	 */
	private async runPagination(
		webview: PreviewWebview,
		script: string,
		isCancelled?: () => boolean,
	): Promise<void> {
		let settled = false;
		const run = webview
			.run<boolean>(script)
			.then(() => {
				settled = true;
			})
			.catch((error: unknown) => {
				settled = true;
				throw error;
			});
		// The guest is destroyed on every abort below, which rejects this. Nothing is left to
		// observe it by then, and an unobserved rejection is a crash in some Electron builds.
		run.catch(() => undefined);

		const abort = async (message: string): Promise<never> => {
			// Ask what it was working on *before* the guest is destroyed — afterwards there is
			// nothing left to ask. A locked guest will not answer; the timeout gives up rather
			// than turning a diagnostic into a second hang.
			const where = await Promise.race([
				webview.run<StallSnapshot | null>(STALL_SNAPSHOT_SCRIPT).catch(() => null),
				new Promise<null>((resolve) => window.setTimeout(() => resolve(null), STALL_SNAPSHOT_TIMEOUT_MS)),
			]);
			console.error('[multi-exporter] pagination gave up; last known state:', where);
			this.resetGuest();
			throw new Error(`${message}${describeStall(where)}`);
		};

		let pages = 0;
		let lastChange = Date.now();
		while (!settled) {
			await new Promise<void>((resolve) => window.setTimeout(resolve, PAGINATION_POLL_MS));
			if (settled) break;

			if (isCancelled?.() === true) {
				// Cancelling mid-pagination has to take the guest with it: the work is in another
				// process and nothing else will stop it.
				this.resetGuest();
				throw new ExportCancelled();
			}

			// A guest locked in synchronous work never answers; that is a stall, so let the
			// clock below decide rather than treating the silence as a separate failure.
			const observed = await webview.run<number>(PAGE_COUNT_SCRIPT).catch(() => pages);
			if (observed !== pages) {
				pages = observed;
				lastChange = Date.now();
			}

			if (pages > RUNAWAY_PAGE_CEILING) {
				await abort(
					`Pagination ran away: ${pages} pages and still going, which is past anything a real ` +
						'document produces. A break rule is almost certainly pushing the same content forward ' +
						'forever — try turning off “Keep headings with their text” in the profile’s Page ' +
						'settings, or removing its break-before / break-after rules.',
				);
			}
			if (Date.now() - lastChange > PAGINATION_STALL_MS) {
				await abort(
					`Pagination stopped making progress after ${pages} page${pages === 1 ? '' : 's'} and was ` +
						`given up on after ${Math.round(PAGINATION_STALL_MS / 1000)}s. The paginator is stuck on ` +
						'a single page — usually one element it cannot fit and cannot break. Check the ' +
						'developer console for a paged.js error.',
				);
			}
		}

		try {
			await run;
		} catch (error) {
			throw await this.describePaginationFailure(webview, error);
		}
	}

	/**
	 * Say that the *paginator* threw, and where it was when it did.
	 *
	 * paged.js's errors are written for someone reading its source: csstree's `item doesn't
	 * belong to list`, thrown out of the polisher by a stylesheet whose selector list trips two
	 * rule handlers at once, is a true sentence about a linked list and tells the user nothing
	 * about their profile. The stage marker is what turns it into a location — a throw at
	 * `preview-called` with no pages is the stylesheet, one at `laying-out-page` is the content.
	 */
	private async describePaginationFailure(webview: PreviewWebview, error: unknown): Promise<Error> {
		if (this.disposed || isGuestGoneError(error)) return error instanceof Error ? error : new Error(String(error));
		const message = error instanceof Error ? error.message : String(error);
		const where = await webview.run<StallSnapshot | null>(STALL_SNAPSHOT_SCRIPT).catch(() => null);
		console.error('[multi-exporter] paged.js threw during pagination; last known state:', where, error);

		const stage = where?.stage === null || where?.stage === undefined ? '' : ` It was at “${where.stage}”.`;
		const blame =
			where === null || where.pageCount === 0
				? ' No page had been laid out yet, so the profile’s stylesheet is the cause rather than the note —' +
					' check its @page, break and selector rules.'
				: ` It had laid out ${where.pageCount} page${where.pageCount === 1 ? '' : 's'}.`;
		return new Error(`The paginator (paged.js) failed: ${message}.${stage}${blame}`);
	}

	/**
	 * Restart the page counters at each note, when the profile asks for it.
	 *
	 * Runs **after** pagination and before anything reads or prints the result, because the
	 * totals it needs do not exist until the chunker has finished: a note's length in pages is
	 * an output of pagination, not an input to it. The decision of where the restarts go is
	 * pure and lives in `core/page-numbering.ts`; this only carries it into the guest.
	 *
	 * A no-op for `continuous`, and for a single-document run, where there is nothing to
	 * restart — paged.js's own document-wide counters are already the right answer.
	 */
	private async applyNumbering(
		webview: PreviewWebview,
		numbering: PageNumbering,
		pageCount: number,
		startPages?: readonly number[],
	): Promise<void> {
		if (numbering !== 'per-note') return;
		const documentStartPages = startPages ?? (await webview.run<number[]>(DOCUMENT_START_PAGES_SCRIPT));
		const stamps = planPerNoteNumbering(documentStartPages, pageCount);
		if (stamps.length === 0) return;
		await webview.run<boolean>(numberingScript(stamps));
	}

	private async ensurePolyfill(webview: PreviewWebview): Promise<void> {
		const ready = await webview.run<boolean>(`Boolean(window.${READY_FLAG})`);
		if (ready) return;
		await webview.run<boolean>(bootstrapScript(PAGEDJS_SOURCE));
	}

	private async readPageMap(webview: PreviewWebview): Promise<PaginateResult> {
		return await webview.run<PaginateResult>(PAGE_MAP_SCRIPT);
	}

	/**
	 * Log what actually landed on each page, and warn about content wider or taller than the
	 * page box.
	 *
	 * A block the paginator cannot fit is not shrunk, it is moved: pushed whole to the next
	 * page, leaving the one before it blank below whatever preceded it. On screen that is
	 * indistinguishable from "the preview only rendered part of the note", and there is
	 * nothing in the DOM to inspect afterwards that says so. This says so.
	 */
	/**
	 * The print scale for this export.
	 *
	 * `fitToPage` off prints unscaled: the profile's percentage is a layout zoom, already
	 * applied before pagination (`layoutZoom`), and applying it again here would scale the
	 * whole sheet — margins and furniture included — a second time. On, the guest
	 * measures the worst overflow across the finished pages and this prints at exactly the
	 * scale that brings it inside the page box.
	 *
	 * Measured **after** pagination rather than estimated before it, because "does it fit"
	 * is a fact about the laid-out page and nothing else — the same table fits Letter
	 * landscape and overflows A5 portrait. A measurement that cannot be taken (a guest that
	 * will not answer, a document with no pages) falls back to 1: printing unscaled is the
	 * behaviour every previous version had, and is never worse than printing at a scale
	 * derived from a failed measurement.
	 */
	private async resolveScale(webview: PreviewWebview, page: PageConfig): Promise<number> {
		if (page.fitToPage !== true) return 1;
		try {
			const measured = await webview.run<number>(fitScaleScript(page.fitAxis, clampPagesWide(page.fitPagesWide)));
			return clampScale(measured);
		} catch (error) {
			console.debug('[multi-exporter] fit-to-page measurement unavailable; printing unscaled', error);
			return 1;
		}
	}

	private async reportOverflow(webview: PreviewWebview): Promise<void> {
		try {
			const report = await webview.run<PageDiagnostics>(DIAGNOSTIC_SCRIPT);
			console.debug('[multi-exporter] pagination', report);
			if (report.oversized.length > 0) {
				console.warn(
					'[multi-exporter] %d element(s) do not fit the page box and were moved whole to a later page:',
					report.oversized.length,
					report.oversized,
				);
			}
		} catch (error) {
			console.debug('[multi-exporter] pagination diagnostics unavailable', error);
		}
	}

	/**
	 * Explicit teardown, wired to both modal close and plugin unload.
	 *
	 * A live webview holds a WebContents; leaving one attached leaks a renderer process and
	 * blocks clean plugin removal. An empty `onunload` is the incumbent's bug, not a style
	 * choice.
	 */
	dispose(): Promise<void> {
		this.disposed = true;
		this.webview?.destroy();
		this.webview = null;
		return Promise.resolve();
	}
}

/**
 * Turn a stall snapshot into the tail of an error message a user can act on.
 *
 * Zero pages is a different failure from a stall part-way through, and saying so is the whole
 * value here: paged.js creates a page element *before* it lays anything into it, so no pages at
 * all means it never entered the layout loop. Nothing about the page content can be
 * responsible; the cause is in what runs first — the stylesheet, the break rules applied to the
 * parsed document, or a font that never resolves.
 */
function describeStall(snapshot: StallSnapshot | null): string {
	if (snapshot === null) {
		return ' The paginator did not answer a diagnostic query either, which means it is locked solid rather than merely slow.';
	}

	const stage = snapshot.stage === null ? '' : ` It last reported being at “${snapshot.stage}”.`;
	const size =
		snapshot.sourceElements === null ? '' : ` The document has ${snapshot.sourceElements} elements.`;

	if (snapshot.pageCount === 0) {
		const fonts =
			snapshot.fontsPending > 0
				? ` ${snapshot.fontsPending} font face${snapshot.fontsPending === 1 ? '' : 's'} never finished loading, which blocks layout on its own.`
				: '';
		const reached = snapshot.pagesAreaBuilt
			? 'It built its page container but never laid out a first page'
			: 'It never got as far as building its page container';
		const stuckHandler = describeStuckHandlers(snapshot.hooks);
		return (
			` ${reached}, so nothing about the note's content can be the cause — the fault is in what runs` +
			` before layout.${stuckHandler}${stage}${size}${fonts}`
		);
	}

	const parts: string[] = [];
	if (snapshot.lastElement !== null) parts.push(`last placed ${snapshot.lastElement}`);
	if (snapshot.nextElement !== null) parts.push(`then stuck on ${snapshot.nextElement}`);
	if (parts.length === 0) return ` Nothing identifiable was on the last page.${stage}${size}`;
	return ` It got as far as: ${parts.join(', ')}.${stage} Full detail is in the developer console.`;
}

/** Name the pre-layout handler that started and never finished, if there is one. */
function describeStuckHandlers(hooks: Record<string, string> | null): string {
	if (hooks === null) return '';
	const running = Object.entries(hooks).filter(([, state]) => state === 'running');
	if (running.length === 0) {
		const failed = Object.entries(hooks).filter(([, state]) => state !== 'done');
		return failed.length === 0
			? ' Every pre-layout handler finished, so the hang is after them — font loading or the first layout pass.'
			: ` Handlers that did not finish cleanly: ${failed.map(([name, state]) => `${name} (${state})`).join(', ')}.`;
	}
	return ` It is stuck inside paged.js's ${running.map(([name]) => name).join(' and ')} handler${running.length === 1 ? '' : 's'}.`;
}

/**
 * Wrap each document in its `.mx-document` section.
 *
 * Exported so the preview wraps identically: a stylesheet that targets `.mx-document` must
 * see the same tree on screen as in the PDF.
 *
 * Each section opens with a zero-height meta block carrying the note's name and the export
 * timestamp. That block exists so a running head can say them: CSS Paged Media reads text
 * for a margin box out of the document through `string-set`, and there is no other way to
 * get "the name of the note this page belongs to" into `@top-left` — least of all in a
 * merged export, where the answer changes partway down the PDF. It is sized to nothing
 * rather than `display: none` because paged.js only sets a named string from elements it
 * actually lays out onto a page, and a collapsed element is never laid out.
 *
 * The first section carries an extra class, so a profile stylesheet can exempt the opening
 * note from a rule meant for the ones that follow. A note's own `cssclasses` frontmatter is
 * appended the same way Obsidian puts it on `.markdown-preview-view`, so a profile stylesheet
 * can target it too.
 */
export function wrapDocumentSections(
	documents: readonly RenderedDocument[],
	options: { exportedAt?: Date } = {},
): string {
	const stamp = formatExportStamp(options.exportedAt ?? new Date());
	return documents
		.map((document, index) => {
			const first = index === 0 ? ' mx-document-first' : '';
			const extra =
				document.cssClasses === undefined || document.cssClasses.length === 0
					? ''
					: ` ${document.cssClasses.join(' ')}`;
			const meta =
				`<div class="mx-doc-meta" aria-hidden="true">` +
				`<span class="mx-doc-title">${escapeText(document.title)}</span>` +
				`<span class="mx-doc-date">${escapeText(stamp)}</span>` +
				`</div>`;
			return (
				`<section class="${escapeAttribute(`mx-document${first}${extra}`)}" data-mx-index="${index}"` +
				` data-mx-source="${escapeAttribute(document.sourcePath)}"` +
				` data-mx-title="${escapeAttribute(document.title)}">${meta}${document.html}</section>`
			);
		})
		.join('\n');
}

/**
 * The export timestamp as it appears in a running foot: `2026-08-18 at 09.41`.
 *
 * Local time, and formatted by hand rather than through `toLocaleString`: the same export on
 * two machines should produce the same footer, and a locale-aware formatter would make it
 * depend on the OS region setting. The shape mirrors the LaTeX `\dashdate{\today} at
 * \dottime` this profile was modelled on.
 */
export function formatExportStamp(when: Date): string {
	const pad = (value: number): string => String(value).padStart(2, '0');
	const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
	return `${date} at ${pad(when.getHours())}.${pad(when.getMinutes())}`;
}

function escapeText(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
