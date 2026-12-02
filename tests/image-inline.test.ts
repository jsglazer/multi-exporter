import { describe, expect, it } from 'vitest';
import { BASE64_CHUNK_BYTES, encodeBase64, toDataUri } from '../src/core/base64';
import {
	exceedsImageCap,
	FAILED_IMAGE_CLASS,
	guessImageMimeType,
	IMAGE_FETCH_CONCURRENCY,
	inlineImages,
	isAlreadyInline,
	MAX_IMAGE_BYTES,
	PLACEHOLDER_IMAGE,
} from '../src/core/image-inline';
import type { FetchedImage, ImageSource } from '../src/core/image-inline';
import { ExportReport } from '../src/core/report';
import { el, root } from './fakes/mock-dom';

/** A fetcher backed by a fixed map. `src/core/` performs no network access of its own. */
class MapImageSource implements ImageSource {
	readonly requests: string[] = [];

	constructor(private readonly entries: Record<string, FetchedImage>) {}

	fetch(src: string): Promise<FetchedImage | null> {
		this.requests.push(src);
		return Promise.resolve(this.entries[src] ?? null);
	}
}

const PIXEL: FetchedImage = { mimeType: 'image/png', bytes: Uint8Array.from([1, 2, 3]) };

describe('encodeBase64', () => {
	it('matches known vectors, including both padding lengths', () => {
		const ascii = (text: string): Uint8Array => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
		expect(encodeBase64(ascii('man'))).toBe('bWFu');
		expect(encodeBase64(ascii('ma'))).toBe('bWE=');
		expect(encodeBase64(ascii('m'))).toBe('bQ==');
		expect(encodeBase64(new Uint8Array())).toBe('');
	});

	it('handles bytes above 0x7f', () => {
		expect(encodeBase64(Uint8Array.from([0xff, 0xfe, 0xfd]))).toBe('//79');
	});

	it('builds a data URI', () => {
		expect(toDataUri('image/png', Uint8Array.from([0]))).toBe('data:image/png;base64,AA==');
	});
});

describe('guessImageMimeType', () => {
	it('maps common extensions', () => {
		expect(guessImageMimeType('a/b.PNG')).toBe('image/png');
		expect(guessImageMimeType('a/b.jpeg')).toBe('image/jpeg');
		expect(guessImageMimeType('a/b.svg')).toBe('image/svg+xml');
	});

	it('ignores a query string', () => {
		expect(guessImageMimeType('https://x/y.webp?v=2#frag')).toBe('image/webp');
	});

	it('falls back for anything unrecognised', () => {
		expect(guessImageMimeType('https://x/y')).toBe('application/octet-stream');
	});
});

describe('isAlreadyInline', () => {
	it('recognises self-contained sources', () => {
		expect(isAlreadyInline('data:image/png;base64,AA==')).toBe(true);
		expect(isAlreadyInline('blob:abc')).toBe(true);
		expect(isAlreadyInline('https://example.com/a.png')).toBe(false);
	});
});

describe('inlineImages', () => {
	const options = { timeoutMs: 1000 };

	it('replaces fetched images with data URIs', async () => {
		const document = root(el({ tag: 'img', attrs: { src: 'https://x/a.png' } }));
		const source = new MapImageSource({ 'https://x/a.png': PIXEL });
		const result = await inlineImages(document, source, new ExportReport(), options);

		expect(result.inlined).toBe(1);
		expect(result.failed).toBe(0);
		expect(result.substitutions[0]?.dataUri).toBe('data:image/png;base64,AQID');
		expect(result.substitutions[0]?.originalSrc).toBe('https://x/a.png');
	});

	// Decision: an inlining failure is never fatal. A missing image must not cost a
	// 200-page render.
	it('substitutes a layout-preserving placeholder on failure and keeps going', async () => {
		const document = root(
			el({ tag: 'img', attrs: { src: 'https://x/dead.png' } }),
			el({ tag: 'img', attrs: { src: 'https://x/a.png' } }),
		);
		const report = new ExportReport();
		const result = await inlineImages(document, new MapImageSource({ 'https://x/a.png': PIXEL }), report, options);

		expect(result.failed).toBe(1);
		expect(result.inlined).toBe(1);
		expect(result.substitutions[0]).toMatchObject({ failed: true, dataUri: PLACEHOLDER_IMAGE });
		expect(report.has('image-inline-failed')).toBe(true);
		expect(report.errors).toHaveLength(0);
	});

	it('records the failure against the image URL', async () => {
		const document = root(el({ tag: 'img', attrs: { src: 'https://x/dead.png' } }));
		const report = new ExportReport();
		await inlineImages(document, new MapImageSource({}), report, options);
		expect(report.all[0]?.subject).toBe('https://x/dead.png');
	});

	it('skips images that are already inline', async () => {
		const document = root(
			el({ tag: 'img', attrs: { src: 'data:image/png;base64,AA==' } }),
			el({ tag: 'img', attrs: { src: '' } }),
		);
		const source = new MapImageSource({});
		const result = await inlineImages(document, source, new ExportReport(), options);

		expect(result.skipped).toBe(2);
		expect(source.requests).toEqual([]);
	});

	it('fetches a repeated source only once', async () => {
		const document = root(
			el({ tag: 'img', attrs: { src: 'https://x/a.png' } }),
			el({ tag: 'img', attrs: { src: 'https://x/a.png' } }),
		);
		const source = new MapImageSource({ 'https://x/a.png': PIXEL });
		const result = await inlineImages(document, source, new ExportReport(), options);

		expect(source.requests).toEqual(['https://x/a.png']);
		expect(result.substitutions).toHaveLength(2);
	});

	it('caches a failure too, rather than retrying a dead URL per occurrence', async () => {
		const document = root(
			el({ tag: 'img', attrs: { src: 'https://x/dead.png' } }),
			el({ tag: 'img', attrs: { src: 'https://x/dead.png' } }),
		);
		const source = new MapImageSource({});
		await inlineImages(document, source, new ExportReport(), options);
		expect(source.requests).toEqual(['https://x/dead.png']);
	});

	it('reports the failure class name it expects the shell to apply', () => {
		expect(FAILED_IMAGE_CLASS).toBe('mx-image-failed');
	});

	it('does nothing for a document with no images', async () => {
		const result = await inlineImages(root(), new MapImageSource({}), new ExportReport(), options);
		expect(result).toMatchObject({ inlined: 0, failed: 0, skipped: 0, substitutions: [] });
	});
});

/**
 * Update008 regression tests.
 *
 * Audit findings (Low): base64 was built four characters at a time — millions of string
 * appends for one large image — and images were fetched strictly one after another.
 */
describe('encodeBase64 in chunks', () => {
	const random = (length: number): Uint8Array => {
		const bytes = new Uint8Array(length);
		let seed = 12345;
		for (let i = 0; i < length; i++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			bytes[i] = seed & 0xff;
		}
		return bytes;
	};

	it.each([1, 2, 3, BASE64_CHUNK_BYTES - 1, BASE64_CHUNK_BYTES, BASE64_CHUNK_BYTES + 1, BASE64_CHUNK_BYTES * 3 + 2])(
		'matches node for %i bytes, across chunk boundaries',
		(length) => {
			const bytes = random(length);
			expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
		},
	);

	it('encodes a multi-megabyte image correctly', () => {
		const bytes = random(4 * 1024 * 1024 + 1);
		expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
	});
});

describe('inlineImages fetches with bounded concurrency', () => {
	/** Resolves each fetch on demand, recording how many were in flight at once. */
	class GatedSource implements ImageSource {
		inFlight = 0;
		maxInFlight = 0;
		readonly started: string[] = [];
		private readonly waiting: (() => void)[] = [];

		fetch(src: string): Promise<FetchedImage | null> {
			this.started.push(src);
			this.inFlight++;
			this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
			return new Promise((resolve) => {
				this.waiting.push(() => {
					this.inFlight--;
					resolve(src.includes('dead') ? null : PIXEL);
				});
			});
		}

		releaseAll(): void {
			while (this.waiting.length > 0) this.waiting.shift()?.();
		}
	}

	const images = (count: number, dead: number[] = []) =>
		root(
			...Array.from({ length: count }, (_, i) =>
				el({ tag: 'img', attrs: { src: `https://x/${dead.includes(i) ? 'dead' : 'ok'}-${i}.png` } }),
			),
		);

	async function run(source: GatedSource, tree: ReturnType<typeof root>, concurrency?: number) {
		const report = new ExportReport();
		const pending = inlineImages(tree, source, report, {
			timeoutMs: 100,
			...(concurrency === undefined ? {} : { concurrency }),
		});
		// Let the workers start, then drain until finished.
		for (let i = 0; i < 50; i++) {
			await Promise.resolve();
			source.releaseAll();
		}
		return { result: await pending, report };
	}

	it('runs more than one fetch at a time, but never more than the limit', async () => {
		const source = new GatedSource();
		await run(source, images(10));
		expect(source.maxInFlight).toBe(IMAGE_FETCH_CONCURRENCY);
		expect(source.started).toHaveLength(10);
	});

	it('honours an explicit limit', async () => {
		const source = new GatedSource();
		await run(source, images(6), 2);
		expect(source.maxInFlight).toBe(2);
	});

	it('keeps substitutions and warnings in document order', async () => {
		const source = new GatedSource();
		const { result, report } = await run(source, images(6, [1, 4]));
		expect(result.substitutions.map((sub) => sub.originalSrc)).toEqual(
			Array.from({ length: 6 }, (_, i) => `https://x/${i === 1 || i === 4 ? 'dead' : 'ok'}-${i}.png`),
		);
		expect(report.warnings.map((entry) => entry.subject)).toEqual(['https://x/dead-1.png', 'https://x/dead-4.png']);
		expect(result.failed).toBe(2);
		expect(result.inlined).toBe(4);
	});

	it('fetches a repeated src once', async () => {
		const source = new GatedSource();
		const tree = root(
			el({ tag: 'img', attrs: { src: 'https://x/same.png' } }),
			el({ tag: 'img', attrs: { src: 'https://x/same.png' } }),
		);
		const { result } = await run(source, tree);
		expect(source.started).toEqual(['https://x/same.png']);
		expect(result.inlined).toBe(2);
	});

	it('treats a fetcher that throws as one failed image, not a failed export', async () => {
		const throwing: ImageSource = { fetch: () => Promise.reject(new Error('boom')) };
		const report = new ExportReport();
		const result = await inlineImages(root(el({ tag: 'img', attrs: { src: 'https://x/a.png' } })), throwing, report, {
			timeoutMs: 10,
		});
		expect(result.failed).toBe(1);
		expect(report.has('image-inline-failed')).toBe(true);
	});

	it('substitutes a placeholder for an image over the size cap', async () => {
		const huge: ImageSource = {
			fetch: () => Promise.resolve({ mimeType: 'image/png', bytes: new Uint8Array(MAX_IMAGE_BYTES + 1) }),
		};
		const report = new ExportReport();
		const result = await inlineImages(root(el({ tag: 'img', attrs: { src: 'https://x/big.png' } })), huge, report, {
			timeoutMs: 10,
		});
		expect(result.substitutions[0]?.dataUri).toBe(PLACEHOLDER_IMAGE);
		expect(result.failed).toBe(1);
	});
});

describe('exceedsImageCap', () => {
	it('is over only above the cap, and never for an unknown length', () => {
		expect(exceedsImageCap(MAX_IMAGE_BYTES)).toBe(false);
		expect(exceedsImageCap(MAX_IMAGE_BYTES + 1)).toBe(true);
		expect(exceedsImageCap(null)).toBe(false);
		expect(exceedsImageCap(Number.NaN)).toBe(false);
		expect(exceedsImageCap(11, 10)).toBe(true);
	});
});
