import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Update008 regression test. Audit finding (Low): the `pdfs` command was a hard-coded bare name
 * found through `PATH` (which Obsidian launched from the Dock does not have), and a failed
 * detection was cached until restart, so installing PDF Squeezer did nothing.
 */

const execFile = vi.fn();
vi.mock('node:child_process', () => ({ execFile: (...args: unknown[]) => execFile(...args) }));

const { PdfSqueezerCompressor } = await import('../src/shell/squeezer');

/** Make `execFile` succeed for the commands in `working`, fail for anything else. */
function installed(working: Set<string>): void {
	execFile.mockImplementation((command: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => {
		callback(working.has(command) ? null : new Error('ENOENT'));
	});
}

describe('PdfSqueezerCompressor', () => {
	beforeEach(() => {
		execFile.mockReset();
	});

	it('runs the configured path, not a bare "pdfs"', async () => {
		installed(new Set(['/usr/local/bin/pdfs']));
		const compressor = new PdfSqueezerCompressor(() => '/usr/local/bin/pdfs');
		expect(await compressor.isInstalled()).toBe(true);
		expect(await compressor.compress('/out/A.pdf', '/p/x.pdfscp')).toBe(true);
		expect(execFile.mock.calls.map((call) => call[0])).toEqual(['/usr/local/bin/pdfs', '/usr/local/bin/pdfs']);
		expect(execFile.mock.calls[1]?.[1]).toEqual(['/out/A.pdf', '--profile', '/p/x.pdfscp']);
	});

	it('does not remember that it was missing', async () => {
		const working = new Set<string>();
		installed(working);
		const compressor = new PdfSqueezerCompressor(() => '/usr/local/bin/pdfs');
		expect(await compressor.isInstalled()).toBe(false);

		working.add('/usr/local/bin/pdfs'); // the user installs it
		expect(await compressor.isInstalled()).toBe(true);
	});

	it('re-detects when the setting changes', async () => {
		installed(new Set(['/opt/homebrew/bin/pdfs']));
		let path = '/usr/local/bin/pdfs';
		const compressor = new PdfSqueezerCompressor(() => path);
		expect(await compressor.isInstalled()).toBe(false);
		path = '/opt/homebrew/bin/pdfs';
		expect(await compressor.isInstalled()).toBe(true);
	});

	it('remembers a success for the same path', async () => {
		installed(new Set(['/usr/local/bin/pdfs']));
		const compressor = new PdfSqueezerCompressor(() => '/usr/local/bin/pdfs');
		await compressor.isInstalled();
		await compressor.isInstalled();
		expect(execFile).toHaveBeenCalledTimes(1);
	});
});
