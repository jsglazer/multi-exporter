import { PluginSettingTab, Setting } from 'obsidian';
import type { App } from 'obsidian';
import { clampPagesTall, clampPagesWide } from './core/fit-pages';
import { PAGE_SIZES } from './core/page-css';
import { clearFolderProfile, mappingsUnder, pruneFolderProfiles } from './core/profile-resolver';
import {
	createDefaultProfiles,
	DEFAULT_PDFS_PATH,
	duplicateProfile,
	makeProfileId,
	structuredCloneProfile,
} from './core/profiles';
import type { AnnotationMode, PageNumbering, PageSize, Profile } from './core/types';
import { confirm } from './shell/confirm-modal';
import { bindStylesheetInput } from './shell/stylesheet-input';
import type MultiExporterPlugin from './main';

/** Canonical repository. Also `manifest.json`'s `authorUrl` owner. */
export const REPOSITORY_URL = 'https://github.com/jsglazer/multi-exporter';

/** Margin inputs, in CSS shorthand order — the order the description promises. */
const MARGIN_EDGES = ['top', 'right', 'bottom', 'left'] as const;

const EDGE_LABELS: Record<(typeof MARGIN_EDGES)[number], string> = {
	top: 'Top',
	right: 'Right',
	bottom: 'Bottom',
	left: 'Left',
};

/**
 * Settings: profile CRUD and the folder-default map.
 *
 * There is no fixed set of profiles. `Article`, `Dataview` and `Manuscript` ship as starting
 * examples and can be renamed, edited or deleted like any other; the set is expected to grow
 * as document types accumulate. Nothing in the plugin branches on a profile's name — every
 * behavioural difference below is a flag — so a profile created here is a first-class one.
 */
export class MultiExporterSettingTab extends PluginSettingTab {
	private editingProfileId: string | null = null;

	constructor(
		app: App,
		private readonly plugin: MultiExporterPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		this.renderHeader(containerEl);
		this.renderProfileList(containerEl);
		this.renderProfileEditor(containerEl);
		this.renderFolderDefaults(containerEl);
		this.renderGeneral(containerEl);
	}

	/**
	 * Repository link and installed version, first thing on the page.
	 *
	 * The version is read from the loaded manifest rather than from a constant, so it is the
	 * version actually running — the number to quote in an issue, which is the whole reason
	 * it sits next to the repository link.
	 */
	private renderHeader(containerEl: HTMLElement): void {
		const header = containerEl.createDiv({ cls: 'mx-settings-header' });
		const link = header.createEl('a', {
			cls: 'mx-settings-link',
			text: 'Multi Exporter on GitHub',
			href: REPOSITORY_URL,
		});
		link.setAttribute('rel', 'noopener');
		header.createSpan({
			cls: 'mx-settings-version',
			text: `v${this.plugin.manifest.version}`,
		});
		header.createSpan({
			cls: 'mx-settings-header-note',
			text: 'Documentation, stylesheet recipes and issues.',
		});
	}

	private get settings(): MultiExporterPlugin['settings'] {
		return this.plugin.settings;
	}

	private async save(): Promise<void> {
		await this.plugin.saveSettings();
	}

	private renderProfileList(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Profiles').setHeading();

		new Setting(containerEl)
			.setName('Default profile')
			.setDesc('Used when no folder mapping matches.')
			.addDropdown((dropdown) => {
				for (const profile of this.settings.profiles) dropdown.addOption(profile.id, profile.name);
				dropdown.setValue(this.settings.defaultProfileId);
				dropdown.onChange(async (value) => {
					this.settings.defaultProfileId = value;
					await this.save();
				});
			});

		for (const profile of this.settings.profiles) {
			new Setting(containerEl)
				.setName(profile.name)
				.setDesc(profile.id)
				.addButton((button) =>
					button.setButtonText('Edit').onClick(() => {
						this.editingProfileId = profile.id;
						this.display();
					}),
				)
				.addButton((button) =>
					button.setButtonText('Duplicate').onClick(async () => {
						const copy = duplicateProfile(profile, this.settings.profiles);
						this.settings.profiles.push(copy);
						this.editingProfileId = copy.id;
						await this.save();
						this.display();
					}),
				)
				.addButton((button) =>
					button
						.setButtonText('Delete')
						.setWarning()
						.setDisabled(this.settings.profiles.length <= 1)
						.onClick(async () => {
							// Deleting a profile takes its stylesheet and page setup with it, writes
							// `data.json` immediately, and offers no undo. Ask first.
							const ok = await confirm(this.app, {
								title: `Delete “${profile.name}”?`,
								body: [
									'Its stylesheet, page setup and flags are removed for good — there is no undo.',
									...describeDeleteFallout(this.settings, profile),
								],
								confirmText: 'Delete profile',
								destructive: true,
							});
							if (!ok) return;
							this.settings.profiles = this.settings.profiles.filter((other) => other.id !== profile.id);
							// A folder mapping pointing at a deleted profile would resolve to
							// nothing on every export, so the map is pruned with it.
							this.settings.folderProfiles = pruneFolderProfiles(
								this.settings.folderProfiles,
								this.settings.profiles,
							);
							if (this.settings.defaultProfileId === profile.id) {
								this.settings.defaultProfileId = this.settings.profiles[0]?.id ?? '';
							}
							if (this.editingProfileId === profile.id) this.editingProfileId = null;
							await this.save();
							this.display();
						}),
				);
		}

		new Setting(containerEl)
			.addButton((button) =>
				button
					.setButtonText('New profile')
					.setCta()
					.onClick(async () => {
						const template = createDefaultProfiles()[0];
						if (template === undefined) return;
						const name = `Profile ${this.settings.profiles.length + 1}`;
						const created: Profile = {
							...template,
							id: makeProfileId(name, this.settings.profiles),
							name,
						};
						this.settings.profiles.push(created);
						this.editingProfileId = created.id;
						await this.save();
						this.display();
					}),
			)
			.addButton((button) =>
				button.setButtonText('Restore example profiles').onClick(async () => {
					await this.restoreExampleProfiles();
				}),
			);
	}

	/**
	 * Put the shipped examples back — including over the top of examples already present.
	 *
	 * Restoring only what is *missing* cannot repair an example that was edited into a
	 * corner, and cannot deliver a change to a shipped profile to a vault that already has
	 * it, which is exactly when someone reaches for this button. So it overwrites, and the
	 * confirmation names the profiles that are about to be replaced. Profiles the user
	 * created are never touched: only the shipped ids are candidates.
	 */
	private async restoreExampleProfiles(): Promise<void> {
		const examples = createDefaultProfiles();
		const exampleIds = new Set(examples.map((example) => example.id));
		const replaced = this.settings.profiles.filter((profile) => exampleIds.has(profile.id));
		const added = examples.filter((example) => !this.settings.profiles.some((p) => p.id === example.id));

		const ok = await confirm(this.app, {
			title: 'Restore example profiles?',
			body: [
				replaced.length === 0
					? 'Nothing existing will be changed.'
					: `${replaced.map((profile) => `“${profile.name}”`).join(', ')} will be overwritten with the shipped version. Any edits to ${replaced.length === 1 ? 'it' : 'them'} — stylesheet, page setup, flags — are lost.`,
				added.length === 0
					? 'Profiles you created yourself are left alone.'
					: `${added.length} missing example${added.length === 1 ? '' : 's'} will be added. Profiles you created yourself are left alone.`,
			],
			confirmText: 'Restore examples',
			destructive: replaced.length > 0,
		});
		if (!ok) return;

		this.settings.profiles = this.settings.profiles.map(
			(profile) => examples.find((example) => example.id === profile.id) ?? profile,
		);
		this.settings.profiles.push(...added);
		await this.save();
		this.display();
	}

	private renderProfileEditor(containerEl: HTMLElement): void {
		const profile = this.settings.profiles.find((candidate) => candidate.id === this.editingProfileId);
		if (profile === undefined) return;

		const editor = containerEl.createDiv({ cls: 'mx-profile-editor' });
		new Setting(editor).setName(`Editing: ${profile.name}`).setHeading();

		new Setting(editor).setName('Name').addText((text) =>
			text.setValue(profile.name).onChange(async (value) => {
				profile.name = value;
				await this.save();
			}),
		);

		new Setting(editor)
			.setName('CSL style')
			.setDesc("Passed to zotero-manager. Leave empty to use its own configured default.")
			.addText((text) =>
				text.setValue(profile.cslStyle).onChange(async (value) => {
					profile.cslStyle = value;
					await this.save();
				}),
			);

		new Setting(editor).setName('Page').setHeading();

		new Setting(editor).setName('Page size').addDropdown((dropdown) => {
			for (const size of Object.keys(PAGE_SIZES)) dropdown.addOption(size, size);
			dropdown.setValue(profile.page.size);
			dropdown.onChange(async (value) => {
				profile.page.size = value as PageSize;
				await this.save();
			});
		});

		new Setting(editor).setName('Orientation').addDropdown((dropdown) => {
			dropdown.addOption('portrait', 'Portrait');
			dropdown.addOption('landscape', 'Landscape');
			dropdown.setValue(profile.page.orientation);
			dropdown.onChange(async (value) => {
				profile.page.orientation = value === 'landscape' ? 'landscape' : 'portrait';
				await this.save();
			});
		});

		// The scale row is redrawn on toggle rather than merely disabled: "Fit to page" and a
		// fixed percentage are alternatives, and leaving the number visible-but-ignored is how
		// a settings page ends up lying about what it will do.
		new Setting(editor)
			.setName('Fit to page')
			.setDesc(
				'Shrink the whole document until its widest and tallest content fits inside the page box. ' +
					'Measured on the finished pages, so it only ever scales down.',
			)
			.addToggle((toggle) =>
				toggle.setValue(profile.page.fitToPage).onChange(async (value) => {
					profile.page.fitToPage = value;
					await this.save();
					this.display();
				}),
			);

		if (profile.page.fitToPage) {
			new Setting(editor)
				.setName('Fit to')
				.setDesc(
					'Which page constraint is measured. The print scale is one uniform number, so this ' +
						'chooses what to fit for, not how to squeeze — Both satisfies the harsher of the two.',
				)
				.addDropdown((dropdown) => {
					dropdown.addOption('width', 'Width');
					dropdown.addOption('height', 'Height');
					dropdown.addOption('both', 'Both');
					dropdown.setValue(profile.page.fitAxis ?? 'both');
					dropdown.onChange(async (value) => {
						profile.page.fitAxis = value === 'width' || value === 'height' ? value : 'both';
						await this.save();
					});
				});

			// Two numbers, two quite different mechanisms — see `core/fit-pages.ts`. The
			// descriptions say which is which, because a pair of adjacent "pages" inputs that
			// behaved the same way is exactly what a reader would assume.
			new Setting(editor)
				.setName('Pages wide')
				.setDesc(
					'How many page-widths of content to allow before the width fit shrinks anything. ' +
						'1 keeps everything inside the text column; 2 lets a wide table run to twice it.',
				)
				.addText((text) =>
					text
						.setPlaceholder('1')
						.setValue(String(clampPagesWide(profile.page.fitPagesWide)))
						.onChange(async (value) => {
							profile.page.fitPagesWide = clampPagesWide(Number(value));
							await this.save();
						}),
				);

			new Setting(editor)
				.setName('Pages tall')
				.setDesc(
					'Fit the whole document into this many pages by laying it out smaller and paginating ' +
						'again. 0 is no target. Costs an extra pagination or two per export.',
				)
				.addText((text) =>
					text
						.setPlaceholder('0')
						.setValue(String(clampPagesTall(profile.page.fitPagesTall)))
						.onChange(async (value) => {
							profile.page.fitPagesTall = clampPagesTall(Number(value));
							await this.save();
						}),
				);
		} else {
			new Setting(editor)
				.setName('Zoom')
				.setDesc('Percentage the text is laid out at before pagination, where 100 is unscaled. Margins and headers keep their size.')
				.addSlider((slider) =>
					slider
						.setLimits(40, 200, 5)
						.setValue(clampPercent(profile.page.printScale))
						.setDynamicTooltip()
						.onChange(async (value) => {
							profile.page.printScale = value;
							await this.save();
						}),
				);
		}

		// Four inputs in one row is enough to break Obsidian's own Setting layout, so this row
		// carries a class and lays itself out; see `.mx-margins-setting` in `styles.css`.
		const margins = new Setting(editor)
			.setName('Margins')
			.setDesc('Top, right, bottom, left — any CSS length. Inches by default; mm and pt work too.')
			.setClass('mx-margins-setting');

		for (const edge of MARGIN_EDGES) {
			margins.addText((text) => {
				text.setValue(profile.page.margins[edge]).onChange(async (value) => {
					profile.page.margins[edge] = value;
					await this.save();
				});
				// Four identical boxes say nothing about which is which once they hold values.
				// The order is in the description; this is what survives at a glance.
				text.inputEl.setAttribute('title', EDGE_LABELS[edge]);
				text.inputEl.setAttribute('aria-label', `${EDGE_LABELS[edge]} margin`);
			});
		}

		new Setting(editor)
			.setName('Reset page to defaults')
			.setDesc(
				'Restores the shipped page size, orientation, scale, margins and furniture. Leaves the stylesheet alone.',
			)
			.addButton((button) =>
				button.setButtonText('Reset page').onClick(async () => {
					const template = createDefaultProfiles().find((candidate) => candidate.id === profile.id);
					const source = template ?? createDefaultProfiles()[0];
					if (source === undefined) return;
					profile.page = structuredCloneProfile(source).page;
					await this.save();
					this.display();
				}),
			);

		new Setting(editor)
			.setName('Suppress furniture on the first page')
			.setDesc('Emits @page :first with every margin box emptied.')
			.addToggle((toggle) =>
				toggle.setValue(profile.page.suppressFirstPageFurniture).onChange(async (value) => {
					profile.page.suppressFirstPageFurniture = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Keep headings with their text')
			.setDesc(
				'A heading that would land at the foot of a page moves to the next one along with the text under it.',
			)
			.addToggle((toggle) =>
				toggle.setValue(profile.page.keepHeadingsWithText).onChange(async (value) => {
					profile.page.keepHeadingsWithText = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Page numbering in a merged export')
			.setDesc(
				'Per note restarts the count at each note, so the foot reads “1 of 6” then “1 of 12”. ' +
					'Continuous numbers the whole PDF 1…N. Single-note and Separate exports are one document either way.',
			)
			.addDropdown((dropdown) => {
				dropdown.addOption('per-note', 'Restart at each note');
				dropdown.addOption('continuous', 'Continuous across the whole PDF');
				dropdown.setValue(profile.page.pageNumbering);
				dropdown.onChange(async (value) => {
					profile.page.pageNumbering = value as PageNumbering;
					await this.save();
				});
			});

		new Setting(editor).setName('Behaviour').setHeading();

		new Setting(editor)
			.setName('Resolve citations')
			.setDesc('Treat wikilinks whose target is a known cite key as citations.')
			.addToggle((toggle) =>
				toggle.setValue(profile.flags.resolveCitations).onChange(async (value) => {
					profile.flags.resolveCitations = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Emit bibliography')
			.setDesc('Append a bibliography formatted by zotero-manager.')
			.addToggle((toggle) =>
				toggle.setValue(profile.flags.emitBibliography).onChange(async (value) => {
					profile.flags.emitBibliography = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Scan for Pandoc-style citations')
			.setDesc('Opt-in secondary text scan for [@key]. Bare @key is never matched.')
			.addToggle((toggle) =>
				toggle.setValue(profile.flags.pandocCitationScan).onChange(async (value) => {
					profile.flags.pandocCitationScan = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Inline images')
			.setDesc('Embed remote and vault images as data URIs, so exports work offline.')
			.addToggle((toggle) =>
				toggle.setValue(profile.flags.inlineImages).onChange(async (value) => {
					profile.flags.inlineImages = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Use for excalidraw boards')
			.setDesc(
				'Auto-select this profile for a note the excalidraw plugin owns, ahead of folder/default resolution. Only one profile should have this on at a time.',
			)
			.addToggle((toggle) =>
				toggle.setValue(profile.flags.useForExcalidraw).onChange(async (value) => {
					profile.flags.useForExcalidraw = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Annotations')
			.setDesc('Where md-annotation comments go. This setting decides, not the sidebar.')
			.addDropdown((dropdown) => {
				dropdown.addOption('off', 'Omit');
				dropdown.addOption('gutter', 'In the page margin');
				dropdown.addOption('endnotes', 'As endnotes');
				dropdown.setValue(profile.flags.annotationMode);
				dropdown.onChange(async (value) => {
					profile.flags.annotationMode = value as AnnotationMode;
					await this.save();
				});
			});

		new Setting(editor)
			.setName('Run PDF Squeezer')
			.setDesc('Uses the pdfs CLI when installed. Absence is not an error.')
			.addToggle((toggle) =>
				toggle.setValue(profile.flags.runSqueezer).onChange(async (value) => {
					profile.flags.runSqueezer = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('PDF Squeezer profile')
			.setDesc('Optional path to a .pdfscp file.')
			.addText((text) =>
				text.setValue(profile.flags.squeezerProfile ?? '').onChange(async (value) => {
					if (value === '') delete profile.flags.squeezerProfile;
					else profile.flags.squeezerProfile = value;
					await this.save();
				}),
			);

		new Setting(editor)
			.setName('Stylesheet')
			.setDesc('The primary styling surface. @page rules are generated from the settings above and placed before this.')
			.setClass('mx-stylesheet-setting');

		const textarea = editor.createEl('textarea', { cls: 'mx-stylesheet-input' });
		textarea.value = profile.stylesheet;
		bindStylesheetInput(textarea, (value) => {
			profile.stylesheet = value;
			void this.save();
		});

		new Setting(editor).addButton((button) =>
			button.setButtonText('Close editor').onClick(() => {
				this.editingProfileId = null;
				this.display();
			}),
		);
	}

	/**
	 * Folder defaults.
	 *
	 * Stored as a centralised path-prefix map in `data.json` — not as folder notes and not
	 * as `.folder-meta.json` files, so nothing is written into the vault. Resolution is a
	 * nearest-ancestor lookup, so a deep mapping beats a shallow one.
	 */
	private renderFolderDefaults(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Folder defaults').setHeading();
		containerEl.createDiv({
			cls: 'mx-hint',
			text: 'Add a mapping from the folder context menu. The deepest mapping containing a note wins; these apply to single-note and separate exports, not to merged ones.',
		});

		const mappings = mappingsUnder(this.settings.folderProfiles, '');
		if (mappings.length === 0) {
			containerEl.createDiv({ cls: 'mx-hint', text: 'No folder mappings yet.' });
			return;
		}

		for (const [folder, profileId] of mappings) {
			const row = containerEl.createDiv({ cls: 'mx-folder-map-row' });
			row.createSpan({ cls: 'mx-folder-map-path', text: folder === '' ? '(vault root)' : folder });
			const profile = this.settings.profiles.find((candidate) => candidate.id === profileId);
			row.createSpan({ text: profile?.name ?? `${profileId} (missing)` });
			new Setting(row).addButton((button) =>
				button
					.setButtonText('Remove')
					.setWarning()
					.onClick(async () => {
						this.settings.folderProfiles = clearFolderProfile(this.settings.folderProfiles, folder);
						await this.save();
						this.display();
					}),
			);
		}
	}

	private renderGeneral(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Export').setHeading();
		new Setting(containerEl)
			.setName('Open PDF after export')
			.setDesc(
				"Opens the finished PDF with your system's default viewer once export completes. Only when export " +
					'produces a single file — a separate bulk export writing many PDFs is left alone.',
			)
			.addToggle((toggle) =>
				toggle.setValue(this.settings.openPdfAfterExport).onChange(async (value) => {
					this.settings.openPdfAfterExport = value;
					await this.save();
				}),
			);

		new Setting(containerEl)
			.setName('PDF Squeezer command')
			.setDesc(
				'Full path to the pdfs command, used by profiles with "Run PDF Squeezer" on. Obsidian started from ' +
					'the Dock does not search /usr/local/bin, so a bare "pdfs" is usually not found.',
			)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_PDFS_PATH)
					.setValue(this.settings.pdfsPath)
					.onChange(async (value) => {
						this.settings.pdfsPath = value.trim() === '' ? DEFAULT_PDFS_PATH : value.trim();
						await this.save();
					}),
			);

		new Setting(containerEl).setName('Images').setHeading();
		new Setting(containerEl)
			.setName('Image fetch timeout')
			.setDesc('Milliseconds to wait for a remote image before substituting a placeholder.')
			.addText((text) =>
				text.setValue(String(this.settings.imageFetchTimeoutMs)).onChange(async (value) => {
					const parsed = Number.parseInt(value, 10);
					if (Number.isInteger(parsed) && parsed > 0) {
						this.settings.imageFetchTimeoutMs = parsed;
						await this.save();
					}
				}),
			);
	}
}

/**
 * The consequences of a delete, spelled out in the confirmation.
 *
 * Deleting a profile also prunes every folder mapping pointing at it and, if it was the
 * default, hands that role to whatever profile happens to be first. Both are silent
 * side-effects on settings the user configured somewhere else entirely, so they are said
 * out loud before the click rather than discovered afterwards.
 */
function describeDeleteFallout(settings: MultiExporterPlugin['settings'], profile: Profile): string[] {
	const lines: string[] = [];
	const mapped = Object.entries(settings.folderProfiles).filter(([, id]) => id === profile.id);
	if (mapped.length > 0) {
		lines.push(
			`${mapped.length} folder default${mapped.length === 1 ? '' : 's'} pointing at it will be removed too.`,
		);
	}
	if (settings.defaultProfileId === profile.id) {
		const next = settings.profiles.find((other) => other.id !== profile.id);
		lines.push(`It is the default profile; “${next?.name ?? 'the first remaining profile'}” becomes the default.`);
	}
	return lines;
}

/**
 * A persisted percentage the slider can actually display.
 *
 * `data.json` is user-editable and predates this field, so the value can be absent, a string
 * or nonsense. The slider throws its handle off the track for anything outside its limits,
 * which is a broken settings page over a number the export itself already clamps.
 */
function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 100;
	return Math.min(200, Math.max(40, Math.round(value / 5) * 5));
}
