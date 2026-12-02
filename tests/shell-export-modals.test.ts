import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultSettings } from '../src/core/profiles';
import { ExportReport } from '../src/core/report';
import type { PipelineOutcome } from '../src/core/pipeline';

/**
 * Update008 regression tests for the two export dialogs.
 *
 * Audit findings (Low):
 * - both modals set their `running`/`exporting` flag only after the native file dialog
 *   returned, so a second click while it was open started a second export;
 * - a failed or cancelled single-note export left the preview in its print layout.
 */

vi.mock('obsidian', () => import('./fakes/obsidian-mock'));
vi.mock('../src/shell/pagedjs-backend', () => ({
	PagedJsWebviewBackend: class {},
	wrapDocumentSections: () => '',
}));
vi.mock('../src/shell/export-service', () => ({
	ExportService: class {},
	announceOutcome: () => undefined,
	maybeOpenExport: () => Promise.resolve(),
}));

/** A dialog that stays open until the test answers it. */
let answerDialog: (value: string | null) => void = () => undefined;
const showDirectoryDialog = vi.fn(
	(): Promise<string | null> =>
		new Promise((resolve) => {
			answerDialog = resolve;
		}),
);
vi.mock('../src/adapter/obsidian-internals', async (original) => ({
	...(await original<typeof import('../src/adapter/obsidian-internals')>()),
	showDirectoryDialog: () => showDirectoryDialog(),
	showPdfSaveDialog: () => showDirectoryDialog(),
}));

const obsidian = await import('./fakes/obsidian-mock');
const { ExportModal } = await import('../src/shell/export-modal');
const { FolderExportModal } = await import('../src/shell/folder-export-modal');

const app = { metadataCache: { getFileCache: () => null } };

function outcome(init: Partial<PipelineOutcome> = {}): PipelineOutcome {
	return { written: ['/out/Note.pdf'], pageCount: 1, report: new ExportReport(), cancelled: false, ...init };
}

function service(run: () => Promise<PipelineOutcome>) {
	return { run: vi.fn(run), saveSettings: vi.fn(() => Promise.resolve()) };
}

/** Let every queued microtask run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};

interface ExportModalInternals {
	export(): Promise<void>;
	repaginate(): Promise<void>;
	closed: number;
}

function singleNoteModal(run: () => Promise<PipelineOutcome>) {
	const file = Object.assign(new obsidian.TFile(), { path: 'Note.md', basename: 'Note', parent: { path: '' } });
	const svc = service(run);
	const modal = new ExportModal(app as never, file as never, createDefaultSettings(), svc as never) as unknown as ExportModalInternals;
	const repaginate = vi.spyOn(modal, 'repaginate').mockResolvedValue(undefined);
	return { modal, svc, repaginate };
}

describe('single-note export dialog', () => {
	beforeEach(() => {
		showDirectoryDialog.mockClear();
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
	});

	it('ignores a second click while the folder dialog is open', async () => {
		const { modal, svc } = singleNoteModal(() => Promise.resolve(outcome()));
		const first = modal.export();
		const second = modal.export();
		await settle();
		expect(showDirectoryDialog).toHaveBeenCalledTimes(1);

		answerDialog('/out');
		await Promise.all([first, second]);
		expect(svc.run).toHaveBeenCalledTimes(1);
	});

	it('can export again once the first export has finished', async () => {
		const { modal } = singleNoteModal(() => Promise.resolve(outcome()));
		const first = modal.export();
		await settle();
		answerDialog(null);
		await first;
		const again = modal.export();
		await settle();
		expect(showDirectoryDialog).toHaveBeenCalledTimes(2);
		answerDialog(null);
		await again;
	});

	it('re-paginates the preview after a failed export', async () => {
		const { modal, repaginate } = singleNoteModal(() => Promise.reject(new Error('printToPDF failed')));
		const pending = modal.export();
		await settle();
		answerDialog('/out');
		await pending;
		expect(repaginate).toHaveBeenCalledTimes(1);
		expect(modal.closed).toBe(0);
	});

	it('re-paginates the preview after a cancelled export', async () => {
		const { modal, repaginate } = singleNoteModal(() => Promise.resolve(outcome({ written: [], cancelled: true })));
		const pending = modal.export();
		await settle();
		answerDialog('/out');
		await pending;
		expect(repaginate).toHaveBeenCalledTimes(1);
	});

	it('re-paginates when the pipeline recorded the note as failed', async () => {
		const report = new ExportReport();
		report.error('note-export-failed', 'This note could not be exported: boom', 'Note.md');
		const { modal, repaginate } = singleNoteModal(() => Promise.resolve(outcome({ written: [], report })));
		const pending = modal.export();
		await settle();
		answerDialog('/out');
		await pending;
		expect(repaginate).toHaveBeenCalledTimes(1);
		expect(modal.closed).toBe(0);
	});

	it('closes, and does not re-paginate, after a successful export', async () => {
		const { modal, repaginate } = singleNoteModal(() => Promise.resolve(outcome()));
		const pending = modal.export();
		await settle();
		answerDialog('/out');
		await pending;
		expect(modal.closed).toBe(1);
		expect(repaginate).not.toHaveBeenCalled();
	});

	it('leaves the preview alone when the folder dialog is dismissed', async () => {
		const { modal, repaginate, svc } = singleNoteModal(() => Promise.resolve(outcome()));
		const pending = modal.export();
		await settle();
		answerDialog(null);
		await pending;
		expect(svc.run).not.toHaveBeenCalled();
		expect(repaginate).not.toHaveBeenCalled();
	});
});

describe('folder export dialog', () => {
	beforeEach(() => {
		showDirectoryDialog.mockClear();
	});

	it('ignores a second click while the folder dialog is open', async () => {
		const folder = Object.assign(new obsidian.TFolder(), { path: 'Research', name: 'Research' });
		const svc = service(() => Promise.resolve(outcome()));
		const modal = new FolderExportModal(app as never, folder as never, createDefaultSettings(), svc as never) as unknown as {
			export(paths: readonly string[]): Promise<void>;
		};

		const first = modal.export(['Research/A.md']);
		const second = modal.export(['Research/A.md']);
		await settle();
		expect(showDirectoryDialog).toHaveBeenCalledTimes(1);

		answerDialog('/out');
		await Promise.all([first, second]);
		expect(svc.run).toHaveBeenCalledTimes(1);

		// Released afterwards: the next click opens the dialog again.
		const third = modal.export(['Research/A.md']);
		await settle();
		expect(showDirectoryDialog).toHaveBeenCalledTimes(2);
		answerDialog(null);
		await third;
	});
});
