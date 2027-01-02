# baton Code Guidelines

Keep the repo zero-dependency (Node >= 24 native TypeScript stripping, zero build step) and easy to read in narrow diff views.

## Formatting

- **Indentation & endings:** 2 spaces, LF line endings, UTF-8, single final newline, no trailing whitespace. See `.editorconfig`.
- **Line length:** Target **100 characters**; do not exceed **120 characters** for code lines (URLs, regex literals, and inline SVG paths are exempt).
- **Quotes & semicolons:** Double quotes and semicolons in `.ts` and `.js`. Trailing commas on multi-line literals and parameter lists.
- **Checks:** Run `npm run check:format` and `npm test` before finishing changes.

## HTML Template Strings (`public/`)

- Never pack an element with more than 2 attributes onto a single line. Put each attribute (or logical pair) on its own indented line.
- Avoid deeply nested ternary expressions inside template literals. Compute `const` variables (`badgeHtml`, `deltaToggleBtn`, etc.) above the `return` template.
- Keep `public/state.js` pure (no HTML strings or DOM calls). Share repeated HTML helpers in `public/renderers/shared.js`.

## Structure & Reuse

- **No duplicated helpers:** Reuse shared helpers across server, cockpit, and injected inspector code where practical (note: `public/inspector.js` is standalone and cannot use ES imports).
- **Early returns:** Prefer guard clauses over deep `if`/`else` nesting.
- **Small focused diffs:** Do not reformat unrelated files when fixing a bug or adding a feature.
- **Keep comments minimal:** Explain *why* a non-obvious constraint exists, never narrate what the next line does.

## Verification

```bash
npm run check:format
npm test
npm run smoke
```
