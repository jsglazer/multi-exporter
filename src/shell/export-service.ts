import { Notice } from 'obsidian';
import type { App } from 'obsidian';
import { MD_ANNOTATION_STRIP_CLASSES, openExportedFile } from '../adapter/obsidian-internals';
import type { RenderedDocument } from '../core/backend';
import type { ExportPlan } from '../core/export-plan';
import { prepareDocument, runExport } from '../core/pipeline';
import type { DocumentPrepDeps, PipelineDeps, PipelineOutcome } from '../core/pipeline';
import { ExportReport } from '../core/report';
import type { PluginSettings, Profile } from '../core/types';
import { NodeFileWriter } from './fs-writer';
import { ObsidianImageSource } from './image-source';
import { describeAnnotationGateReason, resolveAnnotationGate } from './md-annotation';
import { PagedJsWebviewBackend } from './pagedjs-backend';
import { PdfLibOutlineInjector } from './pdf-outline';
import { ObsidianDocumentRenderer } from './render';
import { PdfSqueezerCompressor } from './squeezer';
import { DomTransforms } from './transforms';
import { describeGateReason, resolveCitationGate } from './zotero';

/**
 * Assembles the pipeline's dependencies and runs a plan.
 *
 * This is the seam between "everything that can be tested headlessly" and "everything that
 * needs Electron". It contains no decisions — every decision it looks like it is making was
 * made in `src/core/` — so there is nothing here a test would want to reach.
 */

export const RENDER_HOST_ROOT_CLASS = 'mx-render-host-root';

export interface ExportRunOptions {
	plan: ExportPlan;
	profileFallback: Profile;
	onProgress?: (fraction: number, label: string) => void;
	isCancelled?: () => boolean;
	/** An already-open backend to reuse, so the preview's container is the one that prints. */
	backend?: PagedJsWebviewBackend;
}

export class ExportService {
	private readonly writer = new NodeFileWriter();
	private readonly outline = new PdfLibOutlineInjector();
	private readonly compressor = new PdfSqueezerCompressor(() => this.getSettings().pdfsPath);
	private readonly transforms = new DomTransforms();

	constructor(
		private readonly app: App,
		private readonly getSettings: () => PluginSettings,
		private readonly persist: () => Promise<void>,
	) {}

	/**
	 * Persist the settings object the modals mutate.
	 *
	 * `lastExportDir` is written by whichever modal ran the export, and without this it only
	 * ever lived until the next reload — the directory picker reopened at the vault root
	 * every single time.
	 */
	async saveSettings(): Promise<void> {
		await this.persist();
	}

	/**
	 * Off-screen host for rendering notes into DOM, attached to the document body.
	 *
	 * Positioned off-screen with real dimensions rather than hidden — Dataview and Datacore
	 * measure their containers, and a collapsed box gives them nothing to measure.
	 */
	createRenderHost(): HTMLElement {
		return activeDocument.body.createDiv({ cls: RENDER_HOST_ROOT_CLASS });
	}

	/**
	 * Prepare a single note exactly as an export would: citations, image inlining and
	 * annotations, in that order, against a throwaway render host.
	 *
	 * This is what the preview calls. It renders the note *and runs the transforms*, because
	 * a preview that skips image inlining shows broken `app://` images that no export would
	 * ever contain — the guest webview has its own session and cannot load them.
	 */
	async prepareDocument(
		sourcePath: string,
		title: string,
		profile: Profile,
	): Promise<{ note: RenderedDocument; report: ExportReport }> {
		const settings = this.getSettings();
		const report = new ExportReport();
		const host = this.createRenderHost();
		try {
			const gate = await resolveCitationGate(this.app, profile.flags.resolveCitations);
			if (gate.reason !== 'ok') {
				report.once('warning', `citations-${gate.reason}`, describeGateReason(gate.reason));
			}
			const citeKeys = gate.provider.available ? await gate.provider.getAllCiteKeys() : new Set<string>();
			const annotations = resolveAnnotationGate(this.app, profile.flags.annotationMode !== 'off');
			if (annotations.reason !== 'ok') {
				report.once('warning', `annotations-${annotations.reason}`, describeAnnotationGateReason(annotations.reason));
			}
			const deps: DocumentPrepDeps = {
				renderer: new ObsidianDocumentRenderer(this.app, host),
				citations: gate.provider,
				annotations: annotations.provider,
				images: new ObsidianImageSource(this.app),
				transforms: this.transforms,
				annotationStripClasses: MD_ANNOTATION_STRIP_CLASSES,
				imageFetchTimeoutMs: settings.imageFetchTimeoutMs,
			};
			const prepared = await prepareDocument(
				{ sourcePath, profile, destination: null, title },
				citeKeys,
				deps,
				report,
			);
			return { note: prepared, report };
		} finally {
			host.detach();
		}
	}

	async run(options: ExportRunOptions): Promise<PipelineOutcome> {
		const settings = this.getSettings();
		const report = new ExportReport();
		const host = this.createRenderHost();
		const ownsBackend = options.backend === undefined;
		const backend = options.backend ?? new PagedJsWebviewBackend(host);
		// A backend of our own lives on the off-screen render host, whose height is `auto` so
		// that Dataview can measure itself. A webview inside an indefinite box hands its guest
		// the replaced-element default of ~150px, and paged.js measures geometry to decide page
		// breaks — so it would paginate against a viewport an inch tall. `setOffscreen` is what
		// gives it real dimensions; it was implemented and never called.
		if (ownsBackend) backend.setOffscreen(true);

		// The citation gate is resolved here, once per export, and never in `onload`: plugin
		// load order is not something either plugin controls.
		const wantsCitations = options.plan.notes.some((note) => note.profile.flags.resolveCitations);
		const gate = await resolveCitationGate(this.app, wantsCitations);
		if (gate.reason !== 'ok') {
			report.once('warning', `citations-${gate.reason}`, describeGateReason(gate.reason));
		}

		// Same rule as the citation gate, one line below it: resolved once per export, at
		// export time, and never in `onload`.
		const wantsAnnotations = options.plan.notes.some((note) => note.profile.flags.annotationMode !== 'off');
		const annotationGate = resolveAnnotationGate(this.app, wantsAnnotations);
		if (annotationGate.reason !== 'ok') {
			report.once(
				'warning',
				`annotations-${annotationGate.reason}`,
				describeAnnotationGateReason(annotationGate.reason),
			);
		}

		const deps: PipelineDeps = {
			renderer: new ObsidianDocumentRenderer(this.app, host),
			citations: gate.provider,
			annotations: annotationGate.provider,
			images: new ObsidianImageSource(this.app),
			transforms: this.transforms,
			backend,
			writer: this.writer,
			outline: this.outline,
			compressor: this.compressor,
			annotationStripClasses: MD_ANNOTATION_STRIP_CLASSES,
			imageFetchTimeoutMs: settings.imageFetchTimeoutMs,
			...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
			...(options.isCancelled === undefined ? {} : { isCancelled: options.isCancelled }),
		};

		try {
			return await runExport(options.plan, options.profileFallback, deps, report);
		} finally {
			// Teardown is explicit and unconditional. A live webview holds a WebContents;
			// leaving one attached leaks a renderer process and blocks plugin removal.
			if (ownsBackend) await backend.dispose();
			host.detach();
		}
	}
}

/** Surface a finished export: one Notice, with the report's own counts. */
export function announceOutcome(outcome: PipelineOutcome): void {
	if (outcome.cancelled) {
		const kept = outcome.written.length;
		new Notice(
			kept === 0
				? 'Export cancelled.'
				: `Export cancelled. Kept the ${kept} file${kept === 1 ? '' : 's'} already written.`,
		);
		return;
	}
	const errors = outcome.report.errors.length;
	const warnings = outcome.report.warnings.length;
	const files = outcome.written.length;
	const suffix =
		errors > 0
			? ` — ${errors} error${errors === 1 ? '' : 's'}`
			: warnings > 0
				? ` — ${warnings} warning${warnings === 1 ? '' : 's'}`
				: '';
	new Notice(
		files === 0
			? `Nothing was exported${suffix}.`
			: `Exported ${files} file${files === 1 ? '' : 's'}, ${outcome.pageCount} page${outcome.pageCount === 1 ? '' : 's'}${suffix}.`,
	);
}

/**
 * Open the export's one output file with the system default app, when the setting asks for it.
 *
 * Only when exactly one file was written: a separate bulk export can write dozens of PDFs,
 * and opening every one would launch dozens of viewer windows for a single click. Single-note
 * and merged exports always write exactly one, so they are the cases this actually serves.
 */
export async function maybeOpenExport(outcome: PipelineOutcome, settings: PluginSettings): Promise<void> {
	if (!settings.openPdfAfterExport || outcome.cancelled || outcome.written.length !== 1) return;
	const [path] = outcome.written;
	if (path === undefined) return;
	try {
		await openExportedFile(path);
	} catch (error) {
		console.error('[multi-exporter] could not open the exported file', path, error);
		new Notice(`Could not open the exported PDF: ${error instanceof Error ? error.message : String(error)}`);
	}
}
