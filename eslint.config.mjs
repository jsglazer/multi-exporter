// Obsidian plugin ESLint flat config (from ~/Dev/devkit).
// typescript-eslint (type-checked) + eslint-plugin-obsidianmd + Prettier compat.
// Lint with: `eslint src`
import tseslint from 'typescript-eslint';
import obsidianmd from 'eslint-plugin-obsidianmd';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
	{
		ignores: [
			'main.js',
			'node_modules/',
			'coverage/',
			'**/*.config.mjs',
			'**/*.config.ts',
		],
	},
	// Brings typescript-eslint base + recommended-type-checked + Obsidian rules.
	...obsidianmd.configs.recommended,
	{
		// obsidianmd enables type-checked rules but leaves project resolution to us.
		files: ['**/*.ts', '**/*.tsx'],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
	},
	{
		files: ['src/**/*.ts'],
		rules: {
			'obsidianmd/ui/sentence-case': [
				'error',
				{
					// Proper nouns and plugin ids that must keep their own capitalisation.
					brands: [
						'Multi Exporter',
						'CSL',
						'Zotero',
						'zotero-manager',
						'md-annotation',
						'PDF Squeezer',
						'Pandoc',
						'Markdown',
						'Dataview',
						'Datacore',
						'URIs',
					],
				},
			],
		},
	},
	{
		// The export draws into a detached print document that never loads the plugin's stylesheet,
		// so these styles have to be set on the elements.
		files: ['src/shell/excalidraw-render.ts'],
		rules: { 'obsidianmd/no-static-styles-assignment': 'off' },
	},
	{
		// Reads MathJax's stylesheet from the main document, and its fonts from app:// URLs, which
		// requestUrl can't fetch.
		files: ['src/shell/mathjax.ts'],
		rules: { 'obsidianmd/prefer-active-doc': 'off', 'no-restricted-globals': 'off' },
	},
	{
		// The bundle targets ES2018, whose Error constructor takes no `cause`; the original message
		// is put in the text instead.
		files: ['src/shell/pagedjs-backend.ts'],
		rules: { 'preserve-caught-error': 'off' },
	},
	// Turn off rules that conflict with Prettier — keep this last.
	prettier,
);
