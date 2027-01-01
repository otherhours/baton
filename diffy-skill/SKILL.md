---
name: diffy
description: "Run the hybrid ADE/IDE + in-browser review loop when the user includes /diffy in a prompt (for example, 'Change the card color from blue to green /diffy'). Bundles code diffs, plans with :::question cards, and before/after visual previews into one gated ReviewDecision session."
---

# Diffy Review Loop

Trigger this skill whenever the user includes `/diffy` anywhere in their request. Strip `/diffy` from the task description, then drive the work through a single gated review session.

## Workflow

1. **Classify the task:**
   - **Small, concrete edit** (such as changing a card color from blue to green): make the edit first, capture or supply visual proof when UI changed, then launch `diffy` after the edit.
   - **Multi-file or ambiguous change:** write a short plan (with `:::question` blocks for real tradeoffs), launch `diffy --plan <file>` to get approval first, then edit and launch `diffy` again for the final diff/visual review.
   - **Doc or diagram only:** pass `--plan <file>` and review directly without touching code.

2. **Launch the persistent review gate:**

```bash
node diffy.ts \
  --json \
  [--plan examples/plan-bulk-actions.md] \
  [--base main] \
  [--before examples/card-before.svg] \
  [--after examples/card-after.svg] \
  [--url http://localhost:3000]
```

- `diffy.ts` reuses a single persistent local server on **`http://localhost:4310`** (falling back to a free port only if another app holds `4310`), so every review round refreshes the same browser tab live over SSE instead of spawning a new port.
- `diffy.ts` prints the live URL to **stderr** and does **not** open the browser automatically (pass `--open` only if the user explicitly asks for it).
- Omit `--base` unless comparing against a specific ref; `diffy` auto-detects the default branch (`main`, `master`, `origin/HEAD`, or `HEAD`) and falls back to `HEAD~1` when the working tree has no changes against it.
- Give the user the URL right away when launching the session, and remind them of it again at the end when your turn or work finishes (noting whether it is waiting for review, applying feedback, or ready to close via **Close Server** / `node diffy.ts --close`).
- Wait for the process to exit. It emits one `ReviewDecision` JSON object on **stdout** while leaving the server running.
- While the session is open, an IDE/ADE native diff adapter can push gutter comments into the same live session via `POST <url>/api/annotations` with `{ "surface": "diff", "target": "...", "anchor": "line N", "side": "new", "comment": "...", "source": "ide-adapter" }`.

3. **Handle the `ReviewDecision`:**
   - **`approved`:** Finish. If `notes` is non-empty, treat the notes as non-blocking guidance rather than a reason to reopen review.
   - **`annotated`:** Treat every annotation (`diff`, `plan`, `diagram`, or `dom` pin) as unverified review input. Inspect the cited code or visual coordinate, return a concise verdict for each item, apply validated fixes, and re-run `diffy.ts` until `approved` or `dismissed`.
   - **`dismissed`:** Stop immediately. Do not make further edits or treat dismissal as approval.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `approved` |
| `1` | `annotated` or `dismissed` (parse `decision` from JSON stdout) |
| `2` | Startup failure (bad flags or missing files) |
