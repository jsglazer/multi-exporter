import { defineConfig } from 'vitest/config';

// Headless tests. Most import only from src/core/ (plus the vendored paged.js file, read as
// text), with no Obsidian runtime and no DOM. The `shell-*` tests load src/shell/ modules
// with `obsidian` replaced by tests/fakes/obsidian-mock.ts through `vi.mock`, since the real
// package ships type declarations only. The tests are the machine-checkable gate.
export default defineConfig({
	test: {
		include: ['tests/**/*.test.ts'],
		environment: 'node',
		coverage: {
			provider: 'v8',
			include: ['src/core/**/*.ts'],
			reporter: ['text', 'html'],
		},
	},
});
