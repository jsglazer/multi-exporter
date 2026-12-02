import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Update008 regression test. Audit finding (Low): a remote or vault image of any size was read
 * and base64-inlined, so one huge response could exhaust the renderer.
 */

const requestUrl = vi.fn();
vi.mock('obsidian', async () => ({ ...(await import('./fakes/obsidian-mock')), requestUrl: (...args: unknown[]) => requestUrl(...args) }));

const obsidian = await import('./fakes/obsidian-mock');
const { ObsidianImageSource } = await import('../src/shell/image-source');
const { MAX_IMAGE_BYTES } = await import('../src/core/image-inline');

(globalThis as { window?: unknown }).window = globalThis;

function source(file: InstanceType<typeof obsidian.TFile> | null = null) {
	const app = {
		vault: {
			adapter: new obsidian.FileSystemAdapter(),
			getFileByPath: () => file,
			readBinary: () => Promise.resolve(new ArrayBuffer(4)),
		},
		metadataCache: { getFirstLinkpathDest: () => null },
	};
	return new ObsidianImageSource(app as never);
}

describe('ObsidianImageSource size cap', () => {
	beforeEach(() => {
		requestUrl.mockReset();
	});

	it('refuses a response that declares itself too large', async () => {
		requestUrl.mockResolvedValue({
			status: 200,
			headers: { 'content-length': String(MAX_IMAGE_BYTES + 1), 'content-type': 'image/png' },
			arrayBuffer: new ArrayBuffer(8),
		});
		expect(await source().fetch('https://x/a.png', 1000)).toBeNull();
	});

	it('refuses a response that is too large without saying so', async () => {
		requestUrl.mockResolvedValue({
			status: 200,
			headers: { 'content-type': 'image/png' },
			arrayBuffer: new ArrayBuffer(MAX_IMAGE_BYTES + 1),
		});
		expect(await source().fetch('https://x/a.png', 1000)).toBeNull();
	});

	it('accepts an ordinary image', async () => {
		requestUrl.mockResolvedValue({
			status: 200,
			headers: { 'content-length': '8', 'content-type': 'image/png' },
			arrayBuffer: new ArrayBuffer(8),
		});
		const image = await source().fetch('https://x/a.png', 1000);
		expect(image?.bytes.byteLength).toBe(8);
		expect(image?.mimeType).toBe('image/png');
	});

	it('refuses a vault image over the cap without reading it', async () => {
		const file = Object.assign(new obsidian.TFile(), { path: 'big.png', stat: { size: MAX_IMAGE_BYTES + 1, ctime: 0, mtime: 0 } });
		expect(await source(file).fetch('big.png', 1000)).toBeNull();
		const small = Object.assign(new obsidian.TFile(), { path: 'small.png', stat: { size: 4, ctime: 0, mtime: 0 } });
		expect((await source(small).fetch('small.png', 1000))?.bytes.byteLength).toBe(4);
	});
});
