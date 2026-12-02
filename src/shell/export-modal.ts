import { Modal, Notice, Setting } from 'obsidian';
import type { App, SliderComponent, TFile } from 'obsidian';
import { showDirectoryDialog } from '../adapter/obsidian-internals';
import { planSeparateExport, singleNoteDestination } from '../core/export-plan';
import { composeCss } from '../core/pipeline';
import { RunGuard } from '../core/run-guard';
import { isExcalidrawNote } from '../core/excalidraw';
import { resolveProfileByCssClasses, resolveProfileForExcalidraw, resolveProfileForPath } from '../core/profile-resolver';
import { structuredCloneProfile } from '../core/profiles';
import { applyFitInputs, clampPagesTall, clampPagesWide, layoutZoom } from '../core/fit-pages';
import type { AnnotationMode, PluginSettings, Profile } from '../core/types';
import { announceOutcome, ExportService, maybeOpenExport } from './export-service';
import { PagedJsWebviewBackend, wrapDocumentSections } from './pagedjs-backend';
import { normalizeCssClasses } from './render';

/**
 * Single-note export, with the live preview.
 *
 * The container created here **is** the preview and **is** what gets printed. Changing the
 * profile, its stylesheet or its page geometry re-paginates in place; nothing is recreated,
 * and the export does not render again. That is the whole guarantee: the preview cannot
 * drift from the output, because it is the output.
 */
export class ExportModal extends Modal {
	private backend: PagedJsWebviewBackend | null = null;
	private profile: Profile;
	private status: HTMLElement | null = null;
	/** Held from the click, through the folder dialog, to the end of the export. */
	private readonly exportGuard = new RunGuard();
	/** Output file name, without `.pdf`. Starts as the note's own name. */
	private fileName: string;
	/**
	 * Per-export orientation, overriding the profile's own for this run only.
	 *
	 * `'profile'` — the default — means "whatever the profile says", which is not the same
	 * thing as picking the value the profile currently holds: switching profile then has to
	 * change the orientation too, and it does, because nothing was pinned.
	 */
	private orientation: 'profile' | 'portrait' | 'landscape' = 'profile';
	/**
	 * Per-export zoom, as a percentage. `null` means "whatever the profile says".
	 *
	 * Moved with both page inputs empty, it also turns fitting off for this export.
	 *
	 * The profile's `printScale`, reached from the modal rather than only from the profile,
	 * because "this one note wants to be smaller" is a per-export thought, not a per-profile
	 * one. It is a layout zoom applied before pagination (`layoutZoom`), so the preview
	 * re-paginates when it moves.
	 */
	private zoom: number | null = null;
	/**
	 * Per-export annotation mode, on the same terms as `orientation` above.
	 *
	 * The profile flag stays authoritative when this is `'profile'`, which is the point:
	 * nothing about `md-annotation`'s sidebar toggles reaches the PDF, and never will. What
	 * this adds is the missing *deliberate* override — only the Manuscript profile ships
	 * annotations on, so exporting an annotated note with any other profile silently drew
	 * nothing, and the only way to change that was to edit the profile.
	 */
	private annotations: AnnotationOverride = 'profile';
	/**
	 * Per-export page targets. `null` means "whatever the profile says".
	 *
	 * `pagesWide` widens the fit's tolerance; `pagesTall` is a page-count target that
	 * re-paginates. A number in either turns fitting on for that axis — see `applyFitInputs`
	 * in `core/fit-pages.ts`, which also explains why they are two different mechanisms.
	 */
	private pagesWide: number | null = null;
	private pagesTall: number | null = null;
	/** Held so the page inputs and profile dropdown can grey it out and re-seat it. */
	private zoomSlider: SliderComponent | null = null;
	/**
	 * The pagination currently in flight, plus whether another was asked for while it ran.
	 *
	 * Pagination is not re-entrant: every run destroys the previous paged.js polisher and
	 * chunker inside the guest, so a second run starting while the first is mid-`preview()`
	 * pulls the objects out from under it. That is a guest-side crash, and once the guest's
	 * renderer process is gone every later call fails with Electron's
	 * `GUEST_VIEW_MANAGER_CALL ... item doesn't belong to list` — a message about a dead
	 * webview that says nothing about the profile switch that killed it. Flipping the profile
	 * dropdown while the first preview is still rendering is all it takes.
	 */
	private paginating: Promise<void> | null = null;
	private repaginateQueued = false;

	constructor(
		app: App,
		private readonly file: TFile,
		private readonly settings: PluginSettings,
		private readonly service: ExportService,
	) {
		super(app);
		// A note's own `cssclasses` is the most specific signal, so it wins over everything
		// else when one of its classes names a real profile — e.g. `cssclasses: console`
		// picks the "Console" profile even inside a folder mapped to something else. Next, a
		// note the Excalidraw plugin owns auto-selects whichever profile is flagged for it,
		// ahead of folder/default resolution — a board's canvas box has no relationship to
		// whatever profile that folder happens to be mapped to.
		const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
		const cssClasses = normalizeCssClasses(frontmatter?.['cssclasses'] ?? frontmatter?.['cssclass']);
		this.profile =
			resolveProfileByCssClasses(settings.profiles, cssClasses) ??
			(isExcalidrawNote(file.path, frontmatter) ? resolveProfileForExcalidraw(settings.profiles) : null) ??
			resolveProfileForPath(settings.profiles, settings.folderProfiles, file.path, settings.defaultProfileId) ??
			(settings.profiles[0] as Profile);
		this.fileName = file.basename;
	}

	onOpen(): void {
		const { contentEl, modalEl } = this;
		modalEl.addClass('mx-export-modal');
		contentEl.empty();
		contentEl.createEl('h2', { text: `Export ${this.file.basename}` });

		const layout = contentEl.createDiv({ cls: 'mx-export-layout' });
		const previewPane = layout.createDiv({ cls: 'mx-export-preview' });
		const controls = layout.createDiv({ cls: 'mx-export-controls' });

		this.backend = new PagedJsWebviewBackend(previewPane);

		new Setting(controls).setName('Profile').addDropdown((dropdown) => {
			for (const profile of this.settings.profiles) dropdown.addOption(profile.id, profile.name);
			dropdown.setValue(this.profile.id);
			dropdown.onChange((value) => {
				const next = this.settings.profiles.find((profile) => profile.id === value);
				if (next === undefined) return;
				this.profile = next;
				// A zoom the user has not touched follows the new profile, and whether the
				// slider is live at all depends on that profile's own fit setting.
				if (this.zoom === null) this.zoomSlider?.setValue(clampZoom(next.page.printScale));
				this.syncFitControls();
				void this.repaginate();
			});
		});

		new Setting(controls)
			.setName('Orientation')
			.addDropdown((dropdown) => {
				dropdown.addOption('profile', 'Profile default');
				dropdown.addOption('portrait', 'Portrait');
				dropdown.addOption('landscape', 'Landscape');
				dropdown.setValue(this.orientation);
				dropdown.onChange((value) => {
					this.orientation = value === 'portrait' || value === 'landscape' ? value : 'profile';
					void this.repaginate();
				});
			});

		// Two inputs, because they are two mechanisms — and no separate fit switch, because a
		// number in either one already says "fit, on this axis" (see `applyFitInputs`). Text
		// rather than a slider: these are small exact integers a user knows the value of before
		// they touch the control, and dragging to "3" is worse than typing it.
		new Setting(controls)
			.setName('Pages wide')
			.setDesc('A number fits the width to that many pages.')
			.addText((text) => {
				text
					.setPlaceholder(String(clampPagesWide(this.profile.page.fitPagesWide)))
					.onChange((value) => {
						this.updateFitInputs(() => {
							this.pagesWide = value.trim() === '' ? null : clampPagesWide(Number(value));
						});
					});
			});

		new Setting(controls)
			.setName('Pages tall')
			.setDesc('A number fits the height to that many pages.')
			.addText((text) => {
				text
					.setPlaceholder(String(clampPagesTall(this.profile.page.fitPagesTall)))
					.onChange((value) => {
						this.updateFitInputs(() => {
							const pages = value.trim() === '' ? 0 : clampPagesTall(Number(value));
							this.pagesTall = pages === 0 ? null : pages;
						});
					});
			});

		new Setting(controls)
			.setName('Zoom')
			.addSlider((slider) => {
				this.zoomSlider = slider;
				slider
					.setLimits(ZOOM_MIN, ZOOM_MAX, ZOOM_STEP)
					.setValue(clampZoom(this.profile.page.printScale))
					.setDynamicTooltip()
					.onChange((value) => {
						// Moving the slider with both page inputs empty is what turns fitting off
						// for this export, so it can change the pagination too.
						this.updateFitInputs(() => {
							this.zoom = value;
						});
					});
			});
		new Setting(controls)
			.setName('Annotations')
			.addDropdown((dropdown) => {
				dropdown.addOption('profile', 'Profile default');
				dropdown.addOption('off', 'Off');
				dropdown.addOption('gutter', 'Margin cards');
				dropdown.addOption('endnotes', 'Endnotes');
				dropdown.setValue(this.annotations);
				dropdown.onChange((value) => {
					this.annotations = isAnnotationOverride(value) ? value : 'profile';
					// Unlike the fit controls this rewrites the document, so the preview has to
					// render again — highlights, markers and cards are content, not print scale.
					void this.repaginate();
				});
			});

		this.syncFitControls();

		new Setting(controls)
			.setName('File name')
			.addText((text) =>
				text
					.setPlaceholder(this.file.basename)
					.setValue(this.fileName)
					.onChange((value) => {
						this.fileName = value;
					}),
			);

		addOpenAfterExportToggle(controls, this.settings, this.service);

		this.status = controls.createDiv({ cls: 'mx-export-status' });

		const actions = contentEl.createDiv({ cls: 'mx-export-actions' });
		new Setting(actions)
			.addButton((button) =>
				button.setButtonText('Refresh preview').onClick(() => {
					void this.repaginate();
				}),
			)
			.addButton((button) =>
				button.setButtonText('Print…').onClick(() => {
					this.print();
				}),
			)
			.addButton((button) =>
				button
					.setButtonText('Export PDF')
					.setCta()
					.onClick(() => {
						void this.export();
					}),
			);

		void this.repaginate();
	}

	/**
	 * Render the note and paginate it into the preview container.
	 *
	 * Goes through the service's own document preparation — the same citations, image
	 * inlining and annotation handling the export runs, wrapped in the same
	 * `.mx-document` section — so what is on screen is what would print. Rendering and
	 * serialising here directly, as this used to, silently skipped every transform: vault
	 * images stayed `app://` URLs the guest webview cannot load, and the preview showed
	 * broken images no export would ever produce.
	 */
	private async repaginate(): Promise<void> {
		// One pagination at a time, and at most one more queued behind it: the profile
		// dropdown can be changed faster than a document paginates, and every intermediate
		// selection but the last is worth nothing anyway.
		if (this.paginating !== null) {
			this.repaginateQueued = true;
			await this.paginating;
			return;
		}
		this.paginating = this.paginateOnce();
		try {
			await this.paginating;
		} finally {
			this.paginating = null;
		}
		if (this.repaginateQueued) {
			this.repaginateQueued = false;
			await this.repaginate();
		}
	}

	/**
	 * The profile as this export will actually use it.
	 *
	 * A copy whenever the orientation is overridden — never a mutation of the settings
	 * object. The profile in settings is shared with every other export and with the settings
	 * tab, and a per-export choice that quietly rewrote it would outlive the modal.
	 */
	private effectiveProfile(): Profile {
		if (
			this.orientation === 'profile' &&
			this.zoom === null &&
			this.annotations === 'profile' &&
			this.pagesWide === null &&
			this.pagesTall === null
		) {
			return this.profile;
		}
		const copy = structuredCloneProfile(this.profile);
		if (this.orientation !== 'profile') copy.page.orientation = this.orientation;
		copy.page = applyFitInputs(copy.page, { pagesWide: this.pagesWide, pagesTall: this.pagesTall, zoom: this.zoom });
		if (this.annotations !== 'profile') copy.flags.annotationMode = this.annotations;
		return copy;
	}

	/** Send the preview straight to the OS print dialog, instead of writing a PDF file first. */
	private print(): void {
		if (this.backend === null) return;
		try {
			this.backend.printPreview();
		} catch (error) {
			this.fail(error);
		}
	}

	/**
	 * What of the fit inputs reaches the pagination: the page-count target and the layout zoom,
	 * profile defaults included. Pages wide is left out — it only tunes the print-time fit.
	 */
	private layoutKey(): string {
		const page = this.effectiveProfile().page;
		return `${page.fitToPage ? clampPagesTall(page.fitPagesTall) : 0}|${layoutZoom(page)}`;
	}

	/**
	 * Change a fit input, then re-paginate if that changed the layout. Both a page target and
	 * the zoom are applied before pagination, so either one changes what is on screen, and the
	 * preview is the output.
	 */
	private updateFitInputs(change: () => void): void {
		const before = this.layoutKey();
		change();
		this.syncFitControls();
		if (this.layoutKey() !== before) void this.repaginate();
	}

	/**
	 * Grey out the zoom slider while a page input has a number.
	 *
	 * A control that silently does nothing is worse than one that is visibly unavailable: the
	 * fit measurement *replaces* the print scale, it does not compose with it. With both page
	 * inputs empty the slider stays live even for a profile that fits by default, because moving
	 * it is how one export turns that fit off. The page inputs are always live.
	 */
	private syncFitControls(): void {
		this.zoomSlider?.setDisabled(this.pagesWide !== null || this.pagesTall !== null);
	}

	private async paginateOnce(): Promise<void> {
		const backend = this.backend;
		if (backend === null || this.exportGuard.running) return;
		this.setStatus('Rendering…');

		try {
			const profile = this.effectiveProfile();
			const prepared = await this.service.prepareDocument(this.file.path, this.file.basename, profile);
			this.setStatus('Paginating…');
			const result = await backend.paginate({
				html: wrapDocumentSections([prepared.note]),
				css: composeCss(profile),
				page: profile.page,
			});
			const warnings = prepared.report.warnings.length + prepared.report.errors.length;
			if (warnings > 0) console.warn('[multi-exporter] preview report', prepared.report.toLines());
			this.setStatus(
				`${result.pageCount} page${result.pageCount === 1 ? '' : 's'}.` +
					(warnings === 0 ? '' : ` ${warnings} warning${warnings === 1 ? '' : 's'} — see the console.`),
			);
		} catch (error) {
			console.error('[multi-exporter] preview failed', error);
			this.setStatus(`Preview failed: ${describeError(error)}`);
		}
	}

	/**
	 * Export the note through the preview's own backend.
	 *
	 * The guard is taken before the folder dialog opens, so a second click while the dialog is
	 * up does nothing. When the export started but the modal stays open — it failed, was
	 * cancelled or wrote nothing — the preview is paginated again: printing re-lays the
	 * container out for the PDF, and leaving it that way would show a preview that is no longer
	 * what the next export would print.
	 */
	private async export(): Promise<void> {
		const ended = await this.exportGuard.run(() => this.exportOnce());
		if (ended === 'restore-preview') void this.repaginate();
	}

	private async exportOnce(): Promise<'closed' | 'restore-preview' | 'untouched'> {
		let outputDir: string | null;
		try {
			outputDir = await showDirectoryDialog('Export to folder', this.settings.lastExportDir);
		} catch (error) {
			// A dialog that could not be opened is a failure, not a cancellation. Saying so
			// out loud is the difference between a bug report and a mystery.
			this.fail(error);
			return 'untouched';
		}
		if (outputDir === null) return 'untouched';

		this.setStatus('Exporting…');
		try {
			// The export prints through the preview's own backend, so a pagination still in
			// flight is the same re-entrancy hazard as two previews: let it finish first.
			await this.paginating;

			const plan = planSeparateExport({
				paths: [this.file.path],
				sourceRoot: this.file.parent?.path ?? '',
				outputDir,
				profiles: this.settings.profiles,
				folderProfiles: this.settings.folderProfiles,
				defaultProfileId: this.settings.defaultProfileId,
				overrideProfile: this.effectiveProfile(),
			});
			const note = plan.notes[0];
			if (note !== undefined) {
				note.destination = singleNoteDestination(outputDir, this.file.path, this.fileName);
			}

			// The preview's own backend does the printing. That is the guarantee this modal
			// exists to keep: the container on screen is the container that prints, so there
			// is no second pagination pass to drift from what was reviewed — and no second
			// webview whose renderer process has to be spun up and torn down.
			const outcome = await this.service.run({
				plan,
				profileFallback: this.profile,
				...(this.backend === null ? {} : { backend: this.backend }),
			});
			announceOutcome(outcome);
			void maybeOpenExport(outcome, this.settings);
			this.settings.lastExportDir = outputDir;
			void this.service.saveSettings();

			const written = outcome.written[0];
			// Close on success only: a failure leaves the modal up so its message can be read.
			if (written !== undefined && !outcome.cancelled && outcome.report.errors.length === 0) {
				this.close();
				return 'closed';
			}
			const firstError = outcome.report.errors[0];
			this.setStatus(
				outcome.cancelled ? 'Export cancelled.' : firstError !== undefined ? `Export failed: ${firstError.message}` : (written ?? 'Nothing written.'),
			);
			return 'restore-preview';
		} catch (error) {
			this.fail(error);
			return 'restore-preview';
		}
	}

	private fail(error: unknown): void {
		console.error('[multi-exporter] export failed', error);
		new Notice(`Export failed: ${describeError(error)}`);
		this.setStatus(`Export failed: ${describeError(error)}`);
	}

	private setStatus(text: string): void {
		if (this.status !== null) this.status.setText(text);
	}

	/**
	 * Explicit teardown. The webview owns a renderer process and will not go away because
	 * its parent element did.
	 */
	onClose(): void {
		void this.backend?.dispose();
		this.backend = null;
		this.contentEl.empty();
	}
}

/**
 * The "Open PDF after export" switch, on the export dialog itself.
 *
 * It is the settings-tab toggle of the same name, not a per-export override: whether a
 * finished PDF should pop open is a habit, not a property of one note, so flipping it here
 * is remembered — and the settings tab and every later dialog show the same value.
 */
export function addOpenAfterExportToggle(
	containerEl: HTMLElement,
	settings: PluginSettings,
	service: ExportService,
): void {
	new Setting(containerEl)
		.setName('Open PDF after export')
		.setDesc('Only when the export writes a single file.')
		.addToggle((toggle) =>
			toggle.setValue(settings.openPdfAfterExport).onChange((value) => {
				settings.openPdfAfterExport = value;
				void service.saveSettings();
			}),
		);
}

export function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The annotation dropdown's states: defer to the profile, or name a mode outright.
 *
 * `'off'` is a real choice and not the same as `'profile'`: the Manuscript profile ships
 * annotations on, and one export of it has to be able to turn them off without editing the
 * profile every other export shares.
 */
type AnnotationOverride = 'profile' | AnnotationMode;

function isAnnotationOverride(value: string): value is AnnotationOverride {
	return value === 'profile' || value === 'off' || value === 'gutter' || value === 'endnotes';
}

/** The zoom slider's range. Matches the profile setting's, so the two agree on what is sane. */
const ZOOM_MIN = 40;
const ZOOM_MAX = 200;
const ZOOM_STEP = 5;

/**
 * A percentage the slider can actually display.
 *
 * `data.json` is user-editable and predates this field, so a profile's `printScale` can be
 * absent or nonsense; a slider handed a value outside its limits throws its handle off the
 * track. The export clamps the scale again for Chromium regardless.
 */
function clampZoom(value: number): number {
	if (!Number.isFinite(value)) return 100;
	return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value / ZOOM_STEP) * ZOOM_STEP));
}
