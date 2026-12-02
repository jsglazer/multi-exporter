# Multi Exporter

[![GitHub release](https://img.shields.io/github/v/release/jsglazer/multi-exporter?logo=github)](https://github.com/jsglazer/multi-exporter/releases)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/jsglazer/multi-exporter/blob/main/LICENSE)
[![Made with Claude](https://img.shields.io/badge/Made_with-Claude-D97756?logo=anthropic)](https://claude.ai)
[![Gemini Flash Antigravity](https://img.shields.io/badge/Gemini%20Flash-Antigravity-4f86f7?logo=google-gemini&logoColor=white)](https://github.com/google-gemini)
[![CI](https://github.com/jsglazer/multi-exporter/actions/workflows/ci.yml/badge.svg)](https://github.com/jsglazer/multi-exporter/actions/workflows/ci.yml)
[![CodeQL](https://github.com/jsglazer/multi-exporter/actions/workflows/codeql.yml/badge.svg)](https://github.com/jsglazer/multi-exporter/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/jsglazer/multi-exporter/badge)](https://securityscorecards.dev/viewer/?uri=github.com/jsglazer/multi-exporter)

Export Obsidian notes to PDF with **CSS Paged Media**. The live preview *is* the paginated output, so it cannot drift from the file you get.

Obsidian desktop only. macOS is the development and primary target.

## Why

Three kinds of document need exporting from a real vault, and no existing tool handles all three:

1. **Clipped articles** — remote and local images, `cssclasses` frontmatter, prose typography.
2. **Dataview / Datacore pages** — content produced by JavaScript executing against the vault at render time.
3. **Dissertation chapters** — citations, a formatted bibliography, and LaTeX-grade running heads, footers and page numbers.

Pandoc-based exporters parse markdown *text*, so they can never render DataviewJS output. Chromium's `printToPDF` header/footer API is a template string with about five usable classes and honours no CSS margin boxes at all — which puts running heads that track the current section, recto/verso furniture, and suppressed first-page headers permanently out of reach.

## How it works

Obsidian renders the note, so everything a plugin contributes survives. The rendered DOM is then paginated with paged.js inside a `<webview>`, and after pagination **the headers and footers are real elements in the document** — so the export runs `printToPDF` at zero margins and Chromium simply prints what was already on screen.

```
  Note.md  ·  or a folder (bulk export)
      │
      ▼
  Obsidian MarkdownRenderer     Dataview, Datacore, Mermaid, callouts, embeds, gutters
      │
      ▼
  Citation pass                 zotero-manager .api → inline cites + bibliography
      │
      ▼
  Image inlining                remote + local images → data URIs
      │
      ▼
  paged.js  (in webview)        @page, margin boxes, counters, recto/verso
      │
      ▼
  Page counters re-based        merged export: restart page / pages at each note
      │
      ├──────────────────────►  live preview  (this same container)
      ▼
  webview.printToPDF()          margin: 0 — the furniture is already in the DOM
      │
      ▼
  pdf-lib                       outline / bookmarks from paged.js's page map
      │
      ▼
  PDF Squeezer  (optional)      `pdfs <file> [--profile …]` when installed
```

One paginated DOM feeds both the preview and the PDF writer. That property is structural, not a feature to be maintained.

## Features

- **Export profiles — data, not code.** A profile is `{ name, stylesheet, backend, page, flags }`. There is no fixed set: create, duplicate, rename and delete them freely. `Article`, `Dataview` and `Manuscript` ship as *starting examples*, not as an enum the code branches on. Every behavioural difference reads a flag, so a profile you create is indistinguishable from one that shipped. Destructive changes ask first: deleting a profile names the folder defaults that go with it and the profile that inherits the default role, and **Restore example profiles** overwrites the shipped ids — so an example edited into a corner can actually be repaired — after naming exactly what it will replace. Profiles you created yourself are never candidates.
- **Live preview that is the export.** Change the profile, the stylesheet, a margin or a running head and the preview re-paginates in place. Pagination is serialised, so switching profiles faster than a document paginates queues the work instead of racing it. If an export fails or is cancelled, the preview goes back to showing the preview. The preview runs sandboxed in a throwaway session, and clicking a link in it does nothing. Links still work in the PDF.
- **Name the output.** A single-note export takes any file name in the modal, defaulting to the note's own. It is treated as a file name and not a path: sanitised to one segment, interior dots preserved, `.pdf` added exactly once.
- **Print, or save a PDF.** The export modal's **Print…** button sends the live preview straight to the OS print dialog — the same already-paginated container a save would print, not a second render pass — as an alternative to writing a file at all.
- **Open PDF after export.** On by default: opens the one output file with your system's default viewer once a single-note or merged export finishes. Left alone for a separate bulk export, which can write many files at once. The switch is in Settings → Multi Exporter and on both export dialogs. It is one remembered setting, so flipping it in a dialog changes it everywhere.
- **Real page furniture.** `@page` margin boxes, `counter(page)` / `counter(pages)`, `@page :first`, `@page :left` / `:right` for recto/verso, `orphans` / `widows` / `break-*`. **Keep headings with their text** is a Page toggle, on by default: a heading that would land at the foot of a page moves to the next one along with the paragraph under it. `orphans` and `widows` cannot express that — they count lines *inside* one block, and a stranded heading is a break *between* two. Two named strings are supplied for you — `doctitle` and `docdate` — so a running head can carry the note's name and the export timestamp, and stays correct in a merged export where the answer changes partway down the PDF. The `Article` example uses all four boxes: note name and author over a 0.4pt head rule, `n of m` and the timestamp under a foot rule.
- **Tables get a visible default border.** No Obsidian theme CSS reaches the export, so a table with none of its own styling would otherwise print with no borders at all; the base stylesheet gives every table `border-collapse: collapse` and a `1px solid` border, and any profile's own stylesheet still wins.
- **`cssclasses` respected.** A note's own `cssclasses` frontmatter — a single class, a list, or several space-separated in one string — is carried onto its exported `.mx-document` wrapper, exactly the way Obsidian's own reading view puts it on `.markdown-preview-view`, so a profile stylesheet can target just that note.
- **Bulk folder export**, recursive, markdown-only, ordered alphabetically by folder hierarchy then file name — case-insensitively, matching Obsidian's own file explorer:
  - **Separate** — one PDF per note, reproducing the source hierarchy on disk. Each PDF is written as soon as its note is done. A note that fails is listed as an error in the export report and the rest still export, and cancelling keeps every file already written.
  - **Merged** — a single PDF with a combined outline and running heads that carry across note boundaries. **Each note starts on its own page**, and **page numbering restarts at each note by default** — `1 of 6`, then `1 of 12` — and a Page setting switches it to one continuous 1…N count instead. The whole merge is still paginated in a single pass, which is what keeps the preview identical to the output; only the counters are re-based.
- **Never overwrites.** If a file already exists at the destination, the export is written beside it as `Name 2.pdf`, `Name 3.pdf`, … and the report says so. Files are created exclusively, so a file that appears between the check and the write is skipped too, never replaced.
- **PDF bookmarks** built from paged.js's page map, nested by heading level.
- **Citations and bibliography** via [`zotero-manager`](https://github.com/jsglazer/zotero-manager)'s public API. This plugin implements no citation formatting of its own.
- **Image inlining** — remote and vault images become data URIs before pagination, so an export is reproducible and works offline. Images are fetched four at a time, and any image over 25 MB becomes a placeholder (marked `.mx-image-failed`) rather than being inlined.
- **PDF Squeezer** — runs the `pdfs` CLI on each finished file when it is installed, with the squeezer settings of the profile that produced that file. Absence is not an error. The command's location is the **PDF Squeezer command** setting (default `/usr/local/bin/pdfs`), because Obsidian started from the Dock does not search `/usr/local/bin`. Installing it or fixing the path takes effect on the next export, without a restart.
- **`md-annotation` annotations** — read from that plugin's public API, not from the rendered page, so the export never depends on what its sidebar happened to be showing. Highlights are drawn in the category's own colour; a comment prints either as a numbered endnote or as a card in the page margin, decided by the profile or by the export modal and never by another plugin's visibility toggles. Whatever that plugin drew into the rendered page is taken back out first — including the class it paints onto elements it does not own, such as a highlighted equation, which is unmarked in place rather than unwrapped. Each annotation is located in the rendered note by its stored quote and context, and one that can no longer be found is **reported in the export report**, not silently dropped.
- **[`virtual-outliner`](https://github.com/jsglazer/virtual-outliner) outlines.** An outlined note prints as it reads on screen: numbered (`1.0`, `1.1`, `I.B.3` …), indented and in each level's font, colour and spacing, instead of with its raw `@`/`@@` lines. The export follows the note's current outline view (outline only, body only, or both) and its folds. Comment lines and editing aids (fold arrows, ¶ marks) never print. The outliner does this through its public API (v1.0.40 or later), and its styles are written inline because no plugin stylesheet reaches the export. Without the outliner, or for a note with no outline, nothing changes.
- **Per-export overrides.** The single-note modal can change **orientation**, **fit to page**, **zoom**, and **where annotations go** for one run without touching the profile — every one of them defaults to *Profile default*, which is not the same as pinning the value the profile currently holds: switch profile and an untouched control follows it.
- **Fit to page.** Optional: measure the finished pages and print at exactly the scale that brings the widest or tallest content inside the page box, instead of letting the paginator push an oversized table or screenshot whole onto a page of its own. Off, the profile's **Zoom** is used instead (below). Two numbers tune it, and they are two different mechanisms:
  - **Pages wide** is a *tolerance*. Nothing flows sideways in CSS Paged Media, so this cannot mean two sheets side by side: `1` shrinks anything wider than the text column, `2` accepts content up to twice that width unscaled and only shrinks what is worse.
  - **Pages tall** is a *target page count*, and a page count can only be changed by paginating again — so the export lays the flow out smaller and re-paginates until the document fits, bounded by four attempts and a floor past which the type would stop being readable. A target it cannot reach is noted in the console and the export completes at the floor. The preview runs the identical search, because the preview is the output.
- **Zoom.** A layout zoom from 40% to 200%, set per profile and per export, applied to the text flow *before* pagination rather than as a print scale afterwards. Moving the slider re-paginates the preview straight away, so the page count follows the zoom while the margins, running heads and footers keep their size, and the PDF prints at 100%. While a Pages wide or Pages tall number is set, the fit owns the scale and the zoom slider is greyed out.

## Installation

Not in the community plugin store yet. Install manually or with BRAT.

**Manual:** copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/multi-exporter/`, then enable the plugin.

**From source:**

```sh
npm install
npm run build      # tsc --noEmit && esbuild → main.js
npm test           # 429 headless tests, no Obsidian required
```

## Usage

| Action | Where |
|---|---|
| Export a note | Right-click the note → **Export to PDF**, or the command palette |
| Export a folder | Right-click the folder → **Export folder to PDF** |
| Set a folder's default profile | Right-click the folder → **Default export profile** |
| Edit profiles and stylesheets | Settings → Multi Exporter |

Folder defaults resolve **nearest-ancestor**: the deepest mapped folder containing a note wins, and they are stored as a path-prefix map in the plugin's `data.json` — nothing is written into your vault. They apply to single-note and Separate exports. **Merged export uses exactly one profile** for the whole document: one PDF cannot have a different page size, orientation or margin box set every few pages and still be a document.

### Page controls

Everything above the stylesheet editor shapes the *page* rather than the content, and is turned into `@page` rules for you. Most are self-explanatory; these three are not.

| Control | What it does |
|---|---|
| **Suppress furniture on the first page** | Emits `@page :first` with all six margin boxes set to `content: none`, so page one prints bare while every later page carries its running head and foot — the CSS Paged Media equivalent of LaTeX's `\thispagestyle{empty}`. It is all six boxes or none: to keep the page number on page one but drop the header, leave this off and override the boxes you *do* want empty in your stylesheet, which is parsed after the generated rules. Note that "first page" means the first page of the **PDF**, not of each note — a merged export fires it once. |
| **Keep headings with their text** | Emits `break-after: avoid` for `h1`–`h6`, so a heading that would land at the foot of a page moves to the next one along with the paragraph under it. On by default. `orphans` and `widows` cannot express this — they count lines *inside* one block, and a stranded heading is a break *between* two. Opt a level back out with `break-after: auto` in your stylesheet. |
| **Page numbering in a merged export** | *Restart at each note* (the default) makes a ten-note merge read `1 of 6`, `2 of 6`, … then `1 of 12` again. *Continuous* numbers the whole PDF 1…N. Single-note and Separate exports are one document either way, so this changes nothing for them. |

**Furniture** throughout means the running heads and feet — everything printed in the `@page` margin boxes rather than in the text block.

### Customising a stylesheet

The stylesheet is the primary styling surface — everything about how an export *looks* is a profile stylesheet, edited in **Settings → Multi Exporter → Edit → Stylesheet**. There is no theme to fight and no template to override: the CSS you write is the CSS that paginates.

Each export is built from two stylesheets, concatenated in this order:

1. **Generated `@page` rules** — page size, margins, margin-box furniture, `orphans` / `widows`. These come from the *Page* controls above the editor, not from your CSS.
2. **Your profile stylesheet** — everything else. It comes last, so it wins every tie.

Both are handed to paged.js's polisher, which is what makes `@page` real: page geometry, margin boxes and page counters are resolved *before* Chromium prints, so the PDF is printed at zero margins from a document whose headers and footers are already ordinary elements.

**What the DOM looks like.** You are styling Obsidian's own rendered output, so every selector you would use in a CSS snippet works — `.callout`, `.dataview`, `.internal-link`, `.tag`, `.math`, `.mermaid`, and any class a plugin adds. On top of that, this plugin adds:

| Selector | What it is |
|---|---|
| `.mx-document` | One note inside a merged export; carries `data-mx-title` and `data-mx-source` |
| `.mx-document-first` | Also on the first note, for rules that should skip it |
| `.mx-doc-meta` | Zero-height block opening each note, holding `.mx-doc-title` and `.mx-doc-date` |
| `.mx-bibliography` | The appended bibliography block, with one `div` per entry |
| `.mx-endnotes` | The endnotes block, when the profile or the export modal puts annotations there |
| `.mx-citation` | A resolved citation link; carries `data-mx-citekey` |
| `.mx-image-failed` | An image that could not be fetched, left in place as a marker |
| `.mx-annotation` | A highlight; carries `data-mx-category` and, when it has a note, `data-mx-note` |
| `.mx-annotation-marker` | The superscript number in the text pointing at an endnote or gutter card |
| `.mx-annotation-card` | A gutter card, floated into the page margin by `--mx-gutter-width` |
| `.pagedjs_page`, `.pagedjs_page_content` | paged.js's own per-page wrappers |

**Recipes.**

```css
/* Start every top-level heading on a new page. (Never stranding one at the foot of a page
   is the "Keep headings with their text" toggle in the Page controls — no CSS needed. To
   opt one level back out of it, set `break-after: auto` here; your stylesheet is parsed
   after the generated rules, so it wins.) */
h1 { break-before: page; }
h4 { break-after: auto; }

/* Keep the things that must not be split, unsplit. */
figure, blockquote, pre, table tr { break-inside: avoid; }

/* Repeat table headers on every page a long table spills onto. */
thead { display: table-header-group; }

/* A running head that tracks the current chapter.
   `string-set` captures the text; the margin box that displays it is set in the Page
   controls as `string(chapter)`. */
h1 { string-set: chapter content(text); }

/* The note's name and the export timestamp are captured for you as `doctitle` and
   `docdate` — put `string(doctitle)` in a margin box via the Page controls. Style the
   boxes here; the three top boxes together span the text width, so a border on them is
   a header rule. */
.pagedjs_margin-top-left { font-weight: 700; }
.pagedjs_margin-top-left,
.pagedjs_margin-top-center,
.pagedjs_margin-top-right { border-bottom: 0.4pt solid #000; align-items: flex-end; }

/* Hide something from the export without touching the note. */
.callout[data-callout="todo"] { display: none; }

/* Style resolved citations, or leave them looking like body text. */
.mx-citation { color: inherit; text-decoration: none; }

/* Print link targets after the link text — useful for a document read on paper. */
a[href^="http"]::after { content: " (" attr(href) ")"; font-size: 0.85em; color: #555; }

/* Widen the text block on the binding edge only, using recto/verso pages. */
@page :left  { margin-right: 1.25in; }
@page :right { margin-left: 1.25in; }
```

One rule to leave alone: `.mx-doc-meta` is hidden by collapsing it to zero height rather than with `display: none`, because paged.js only reads a named string off an element it actually lays out onto a page. Giving it `display: none` empties `string(doctitle)` and `string(docdate)`, and the running head silently prints nothing.

**Fonts.** Anything installed on the machine can be named directly. Web fonts are not fetched during pagination, so an `@import` or a remote `@font-face` will not resolve — embed the face as a `data:` URI in the stylesheet if you need one the system does not have.

**Units.** Profiles ship imperial: US Letter, margins in inches. A margin is any CSS length, so `20mm`, `2cm` and `54pt` are all equally valid — change the page size to A4 and type millimetres if that suits the document better.

**Iterating.** The preview *is* the paginated output, so the loop is: edit the stylesheet in settings (it saves as you type), reopen the export modal (or press **Refresh preview**), and look. What you see is what the PDF contains — there is no second rendering pass to disagree with it.

### Citations

Detection runs on the rendered DOM, after Obsidian's renderer and before pagination. It has to: `![[embeds]]` place a transcluded note's citations in this DOM but not in this note's source, merged export has no single source to scan, and Dataview output only exists post-render.

Cite keys are found by **exact set intersection**, not by regex — `a.internal-link[data-href]` values, minus any `#heading` suffix, intersected against `zotero-manager`'s cite-key list. That sidesteps the entire class of regex false positives: email addresses, `@media` in code blocks, social handles in clipped articles.

If `zotero-manager` is missing, disabled, or does not expose API `version: 1`, citation features are disabled **for that export**, the export completes, and it is reported once. It never throws and never blocks a non-citation export.

## Architecture

```
src/core/     Pure decision logic. Zero imports from `obsidian`, node `fs`, or the network.
src/adapter/  The ONE module that touches undocumented internals and Electron.
src/shell/    Obsidian/Electron implementations of the interfaces core declares.
vendor/       Vendored, patched paged.js, with each diff checked in as a .patch.
tests/        429 headless tests. Core tests import only from src/core/; `shell-*` tests load
              src/shell/ against a mocked `obsidian` module (tests/fakes/obsidian-mock.ts).
```

Every capability the pipeline needs — rendering, citations, image bytes, pagination, PDF surgery, disk — arrives as an injected interface, so the whole export sequence runs headlessly against fakes. Filesystem writes go through a `FileWriter`; tests inject `InMemoryFileWriter`, so a test run can never touch a real disk.

The only genuinely untestable surface — a live webview and Chromium's `printToPDF` — sits behind the `ExportBackend` interface. v1 ships exactly one real backend; `tests/fakes/fake-backend.ts` substitutes for it to drive an export end to end.

### The vendored paged.js

paged.js is vendored under `vendor/pagedjs/` rather than imported, because two upstream crashes abort pagination with an error that says nothing about the document being paginated. Each fix is a handful of lines, each diff is checked in as a `.patch`, and each is guarded by a test that extracts the real function from the shipped file and executes it against the input that crashed — so re-vendoring without a patch breaks the build, not just a review.

| Patch | The crash |
|---|---|
| `findElement-null-guard` | `findElement` dereferences a null node at page boundaries, throwing a `TypeError` out of the layout builder. |
| `nth-of-type-following-double-remove` | paged.js gives `*-of-type` pseudos and sibling combinators a rule handler each, and **both remove the rule they rewrite**. One selector list holding both kinds — `p:first-of-type, h1 + p { … }`, ordinary CSS — is removed twice, and csstree throws `item doesn't belong to list` out of the polisher before a single page is laid out. |

The second one was doubly disguised. Electron re-raises *any* exception thrown inside a `<webview>` as `Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: <message>`, so a stylesheet bug arrives looking like a crashed renderer process. The adapter now strips that framing before anything reads the message, and classifies a dead guest by the words Electron uses for death rather than by the wrapper every guest error carries — a missed death costs one honest error message, while a script error misread as a death destroys the true message and substitutes a false one.

### Internals targeted

| Surface | Version |
|---|---|
| Obsidian | 1.12.7 (`minAppVersion` 1.7.2) |
| Electron | 39.8.3 |
| Chromium | 142.0.7444.265 |
| `zotero-manager` | API `version: 1` (plugin v1.1.9) |
| `md-annotation` | v1.0.22, public `api` |
| `virtual-outliner` | v1.0.40, public `api.prepareRenderedExport` |

## Not in v1

Pandoc side-export to DOCX/LaTeX · cross-references and automatic figure numbering · per-note frontmatter overrides · profile export/import as JSON · page-window preview (unnecessary — pagination measured at ~17 ms/page, linear).

**Permanently out of scope:** mobile · a second citation engine · any markdown-source conversion path · content generation.

## Credits

- [paged.js](https://pagedjs.org) (Coko Foundation, MIT) — the paginator.
- [`l1xnan/obsidian-better-export-pdf`](https://github.com/l1xnan/obsidian-better-export-pdf) (MIT) — prior art; the outline-construction technique and the working approach to invoking `MarkdownRenderer` outside a live view.
- [`pdf-lib`](https://github.com/Hopding/pdf-lib) — PDF outline injection.

## License

MIT — see [LICENSE](LICENSE).
