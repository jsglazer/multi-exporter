import { toDataUri } from './base64';
import { toArray } from './dom';
import type { ElementLike, RootLike } from './dom';
import { ExportReport } from './report';

/**
 * Image inlining: every `<img src>` becomes a `data:` URI before pagination, so an export
 * is reproducible and works with the network disconnected.
 *
 * `src/core/` performs no network access. It decides *which* images to inline and *what*
 * each one should become; an injected `ImageSource` does the fetching, and the shell
 * applies the resulting substitutions to the real DOM.
 */

export interface FetchedImage {
	mimeType: string;
	bytes: Uint8Array;
}

/**
 * Fetches an image by URL or vault path. Implemented in the shell over `requestUrl` and the
 * vault adapter; implemented in tests as a fixed map. Returns `null` on any failure — the
 * caller decides what a failure means, and the caller has decided it is never fatal.
 */
export interface ImageSource {
	fetch(src: string, timeoutMs: number): Promise<FetchedImage | null>;
}

/** A 1×1 fully transparent PNG. Preserves the layout box a failed image would have filled. */
export const PLACEHOLDER_IMAGE =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** Class added to any image that could not be fetched, so a stylesheet can mark the gap. */
export const FAILED_IMAGE_CLASS = 'mx-image-failed';

export interface ImageSubstitution {
	element: ElementLike;
	/** Original `src`, kept for the report and for a `data-mx-original-src` attribute. */
	originalSrc: string;
	/** What `src` should become. */
	dataUri: string;
	/** True when the fetch failed and `dataUri` is the placeholder. */
	failed: boolean;
}

export interface InlineImagesResult {
	substitutions: ImageSubstitution[];
	inlined: number;
	failed: number;
	/** Images already inline (`data:`) or otherwise skipped. */
	skipped: number;
}

/** `src` values that are already self-contained and must be left alone. */
export function isAlreadyInline(src: string): boolean {
	return src.startsWith('data:') || src.startsWith('blob:');
}

/** How many images one note fetches at once. Small: enough to overlap latency, not a burst. */
export const IMAGE_FETCH_CONCURRENCY = 4;

/**
 * The largest image the export will inline, in bytes.
 *
 * Every inlined image is carried as base64 text — a third larger than the file — through the
 * serialised note, across the process boundary into the guest and into the PDF. A single
 * multi-hundred-megabyte "image" (a mislabelled video, a misbehaving server) would exhaust
 * the renderer long before it printed. Above this, the image is a placeholder like any
 * other failed fetch.
 */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/** Whether an image is over the cap, by its declared length (when known) or its actual one. */
export function exceedsImageCap(byteLength: number | null, limit = MAX_IMAGE_BYTES): boolean {
	return byteLength !== null && Number.isFinite(byteLength) && byteLength > limit;
}

/**
 * Decide the substitution for every `<img>` under `root`.
 *
 * Fetches run **a few at a time** (`IMAGE_FETCH_CONCURRENCY`), not one at a time: a clipped
 * article with forty images used to spend forty round trips' latency back to back. Still
 * bounded, because hammering one origin with sixty parallel requests is a good way to be
 * rate-limited into a page of placeholders. Each distinct `src` is fetched once, and the
 * substitutions and report lines come out in document order whatever order the fetches finish.
 *
 * A failure — remote or local — is **non-fatal**. The image becomes a transparent
 * placeholder that keeps its layout box, the failure is recorded in the report, and the
 * export continues. A missing image must not cost you a 200-page render.
 */
export async function inlineImages(
	root: RootLike,
	source: ImageSource,
	report: ExportReport,
	options: { timeoutMs: number; concurrency?: number },
): Promise<InlineImagesResult> {
	const substitutions: ImageSubstitution[] = [];
	let inlined = 0;
	let failed = 0;
	let skipped = 0;

	const images: { element: ElementLike; src: string | null }[] = toArray(root.querySelectorAll('img')).map(
		(element) => {
			const src = element.getAttribute('src');
			return { element, src: src === null || src === '' || isAlreadyInline(src) ? null : src };
		},
	);

	const unique = [...new Set(images.flatMap((image) => (image.src === null ? [] : [image.src])))];
	const fetched = await fetchBounded(unique, source, options.timeoutMs, options.concurrency ?? IMAGE_FETCH_CONCURRENCY);

	for (const { element, src } of images) {
		if (src === null) {
			skipped++;
			continue;
		}

		const image = fetched.get(src) ?? null;
		if (image === null) {
			failed++;
			substitutions.push({ element, originalSrc: src, dataUri: PLACEHOLDER_IMAGE, failed: true });
			report.warn('image-inline-failed', 'Image could not be fetched; a placeholder was substituted.', src);
			continue;
		}

		inlined++;
		substitutions.push({
			element,
			originalSrc: src,
			dataUri: toDataUri(image.mimeType, image.bytes),
			failed: false,
		});
	}

	return { substitutions, inlined, failed, skipped };
}

/** Fetch every `src` with at most `limit` in flight. A fetch that throws counts as a failure. */
async function fetchBounded(
	srcs: readonly string[],
	source: ImageSource,
	timeoutMs: number,
	limit: number,
): Promise<Map<string, FetchedImage | null>> {
	const results = new Map<string, FetchedImage | null>();
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < srcs.length) {
			const src = srcs[next++];
			if (src === undefined) continue;
			let image: FetchedImage | null;
			try {
				image = await source.fetch(src, timeoutMs);
			} catch {
				image = null;
			}
			results.set(src, image !== null && exceedsImageCap(image.bytes.byteLength) ? null : image);
		}
	};
	const workers = Math.max(1, Math.min(Math.floor(limit) || 1, srcs.length));
	await Promise.all(Array.from({ length: workers }, () => worker()));
	return results;
}

/** Guess a MIME type from a URL or path. Used only when the fetch reports none. */
export function guessImageMimeType(src: string): string {
	const withoutQuery = src.split(/[?#]/)[0] ?? src;
	const dot = withoutQuery.lastIndexOf('.');
	const extension = dot === -1 ? '' : withoutQuery.slice(dot + 1).toLowerCase();
	switch (extension) {
		case 'png':
			return 'image/png';
		case 'jpg':
		case 'jpeg':
			return 'image/jpeg';
		case 'gif':
			return 'image/gif';
		case 'webp':
			return 'image/webp';
		case 'avif':
			return 'image/avif';
		case 'bmp':
			return 'image/bmp';
		case 'svg':
			return 'image/svg+xml';
		default:
			return 'application/octet-stream';
	}
}
