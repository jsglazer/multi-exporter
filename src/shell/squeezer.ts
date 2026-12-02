import { execFile } from 'node:child_process';
import type { PdfCompressor } from '../core/pipeline';

/**
 * PDF Squeezer's `pdfs` CLI.
 *
 * **Absence is not an error.** If `pdfs` is not installed the export completes uncompressed
 * and the report says so — the plugin does not make an optional third-party binary into a
 * hard dependency of exporting a note.
 *
 * The binary's location is a setting (`pdfsPath`), read on every call so a change in the
 * settings tab takes effect on the next export. Only a *successful* detection is remembered,
 * and only for the path it was made with: remembering a failure meant that installing PDF
 * Squeezer — or fixing the path — did nothing until Obsidian was restarted.
 */

/** Generous: compressing a several-hundred-page PDF is not instant. */
const COMPRESS_TIMEOUT_MS = 180000;
const DETECT_TIMEOUT_MS = 10000;

export class PdfSqueezerCompressor implements PdfCompressor {
	/** The path last confirmed to run. Never a negative result. */
	private confirmedPath: string | null = null;

	constructor(private readonly binaryPath: () => string) {}

	async isInstalled(): Promise<boolean> {
		const path = this.binaryPath();
		if (path === '') return false;
		if (this.confirmedPath === path) return true;
		const ok = await run(path, ['--help'], DETECT_TIMEOUT_MS);
		if (ok) this.confirmedPath = path;
		return ok;
	}

	compress(filePath: string, profilePath: string | undefined): Promise<boolean> {
		const args = profilePath === undefined || profilePath === '' ? [filePath] : [filePath, '--profile', profilePath];
		return run(this.binaryPath(), args, COMPRESS_TIMEOUT_MS);
	}
}

/**
 * `execFile`, not `exec`: arguments are passed as an array and never interpolated into a
 * shell string, so a note title containing a quote or a semicolon cannot become a command.
 */
function run(command: string, args: readonly string[], timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(command, [...args], { timeout: timeoutMs }, (error) => {
			resolve(error === null);
		});
	});
}
