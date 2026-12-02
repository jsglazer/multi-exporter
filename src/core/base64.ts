/**
 * Base64 for data URIs.
 *
 * Implemented here rather than reached for from `Buffer` or `btoa`: `src/core/` must not
 * depend on a node built-in, and depending on an ambient browser global would make core
 * untestable in the node environment the tests run in. It is 20 lines and fully
 * deterministic.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ALPHABET_CODES = Array.from(ALPHABET, (char) => char.charCodeAt(0));
const PAD = '='.charCodeAt(0);

/**
 * Input bytes per chunk. A multiple of 3, so only the last chunk can need padding, and small
 * enough that its output (4/3 of it, as char codes) stays far below the engine's argument
 * limit for `String.fromCharCode.apply`.
 */
export const BASE64_CHUNK_BYTES = 3 * 8192;

/**
 * Encode in chunks: each chunk's characters are built as char codes and turned into a string
 * in one call, then the chunks are joined once.
 *
 * The previous version appended four one-character strings per three input bytes. For a
 * 10 MB image that is over thirteen million string concatenations, run on the UI thread for
 * every image of every note — a visible freeze before the export had even reached the
 * paginator.
 */
export function encodeBase64(bytes: Uint8Array): string {
	const parts: string[] = [];
	for (let start = 0; start < bytes.length; start += BASE64_CHUNK_BYTES) {
		parts.push(encodeChunk(bytes, start, Math.min(start + BASE64_CHUNK_BYTES, bytes.length)));
	}
	return parts.join('');
}

function encodeChunk(bytes: Uint8Array, start: number, end: number): string {
	const codes = new Array<number>(Math.ceil((end - start) / 3) * 4);
	let out = 0;
	for (let i = start; i < end; i += 3) {
		const b0 = bytes[i] ?? 0;
		const b1 = bytes[i + 1] ?? 0;
		const b2 = bytes[i + 2] ?? 0;
		const triple = (b0 << 16) | (b1 << 8) | b2;
		const remaining = end - i;

		codes[out++] = ALPHABET_CODES[(triple >> 18) & 0x3f] ?? PAD;
		codes[out++] = ALPHABET_CODES[(triple >> 12) & 0x3f] ?? PAD;
		codes[out++] = remaining > 1 ? (ALPHABET_CODES[(triple >> 6) & 0x3f] ?? PAD) : PAD;
		codes[out++] = remaining > 2 ? (ALPHABET_CODES[triple & 0x3f] ?? PAD) : PAD;
	}
	return String.fromCharCode.apply(null, codes);
}

export function toDataUri(mimeType: string, bytes: Uint8Array): string {
	return `data:${mimeType};base64,${encodeBase64(bytes)}`;
}
