---
name: diffy
description: "Run the comprehension-first local review cockpit when the user includes /diffy in a prompt. Bundles a structured 'What Changed' walkthrough, round-over-round deltas with agent verdicts, plans with :::question/-multi/-text cards, before/after visual sliders, and live-app DOM annotation into one persistent ReviewDecision v2 session."
---

# Diffy Review Loop

Trigger this skill whenever the user includes `/diffy` anywhere in their request. Strip `/diffy` from the task description, then drive the work through one persistent multi-round review session.

## Workflow

1. **Classify the task:**
   - **Small, concrete edit:** make the edit first, supply `--summary` (optional) plus `--before`/`--after` or `--url http://localhost:PORT/` when UI changed, then launch `diffy`.
   - **Multi-file or ambiguous change:** write a short plan (using `:::question`, `:::question-multi`, or `:::question-text` for real tradeoffs), launch `diffy --plan <file>` first, then implement and launch `diffy` again for the final walkthrough/diff/live review.
   - **Doc or diagram only:** pass `--plan <file>` and/or `--diagram <file.mmd>` directly without touching code.

2. **Launch the persistent review gate:**

```bash
node /Users/hgo/repos/diffy/diffy.ts \
  --json \
  [--summary summary.json] \
  [--resolutions resolutions.json] \
  [--plan plan.md] \
  [--diagram flow.mmd] \
  [--base main] \
  [--before before.png] \
  [--after after.png] \
  [--url http://localhost:3000]
```

- `diffy` reuses a single persistent daemon on **`http://localhost:4310`** (falling back to a free port only if another app holds `4310`), isolating each repo into its own `/s/<sessionId>` URL so concurrent repos never collide.
- `diffy` prints the live URL to **stderr** and does **not** open the browser automatically (pass `--open` only if requested).
- Omit `--plan` when there is no plan file; `diffy` automatically builds a diff-derived walkthrough when `--summary` is omitted.
- On every follow-up round after `annotated`, pass `--resolutions <file.json>` with an explicit verdict (`fixed`, `disputed`, `deferred`, or `question`), short explanation, and evidence ref for every prior annotation you addressed.
- Give the user the session URL right away when launching, and remind them of it again when your turn finishes.

3. **Handle the `ReviewDecision` v2 JSON:**
   - **`approved`:** Done. Treat `notes` as non-blocking guidance.
   - **`annotated`:** Treat every item in `reopenedAnnotationIds` and `openAnnotations` (including `dom` selector/component hints, `diff` lines, `plan` sections, and `walkthrough` cards) as unverified review input. Inspect the cited code or live element, apply validated fixes, and re-run `diffy` with `--resolutions` until `approved` or `dismissed`.
   - **`dismissed`:** Stop immediately. Do not make further edits or treat dismissal as approval.

## Management commands

- `node /Users/hgo/repos/diffy/diffy.ts --list` — list active sessions
- `node /Users/hgo/repos/diffy/diffy.ts --close --session <id>` — close one session
- `node /Users/hgo/repos/diffy/diffy.ts --close` — stop the daemon

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | `approved` |
| `1` | `annotated` or `dismissed` (parse `decision` from JSON stdout) |
| `2` | Startup/usage failure |
