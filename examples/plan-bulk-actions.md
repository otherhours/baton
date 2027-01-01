# Plan: Bulk Actions, Server Search, and CSV Export

This plan covers adding multi-select bulk status updates, async search, and CSV export to the Team Tasks board.

## Summary of changes

| Area | File | Purpose |
| --- | --- | --- |
| API | `src/api/tasks.ts` | Add `searchTasks` and `bulkUpdateStatus` |
| State | `src/hooks/useTasks.ts` | Run async search and optimistic bulk updates |
| UI | `src/components/BulkActionBar.tsx` | Toolbar for bulk status updates and CSV export |
| Export | `src/utils/exportCsv.ts` | Serialize and download selected tasks as CSV |

## Rollout phases

1. Ship selection state, `BulkActionBar`, and `bulkUpdateStatus` behind the existing board view.
2. Add cancellation guards (`AbortController` or request sequence counter) to `useTasks` search.
3. Harden CSV export with proper quoting and formula-prefix neutralization.
4. Prune deleted and hidden task IDs from `selectedIds`.

## Open decisions

:::question
What should happen to selected tasks when the user changes a filter?

Right now, `selectedIds` keeps every ID the user checked even after a filter hides those rows. Keeping hidden selections lets people gather tasks across views, while clearing prevents accidental bulk edits on rows they cannot see.

- [ ] Keep hidden selections and show the total count
- [ ] Clear selections whenever filters change — safer for bulk edits
- [ ] Keep selections, but only apply bulk actions to visible rows

Recommended: Clear selections whenever filters change
:::

:::question
How should `bulkUpdateStatus` behave when one task fails validation?

For example, `t-104` rejects being marked done until the retry policy is signed off. Today the mock API rejects the entire batch, and the client rolls back to a captured snapshot.

- [ ] All-or-nothing batch rollback — simpler server contract
- [ ] Partial success with per-task error banner — lets valid tasks finish

Recommended: All-or-nothing batch rollback
:::

:::question
Which CSV fields should be included in the exported file?

Users asked for a quick snapshot they can paste into a spreadsheet. More columns increase the surface area for quoting and formula-injection bugs.

- [ ] Minimal (`id`, `title`, `status`)
- [ ] Current set (`id`, `title`, `assignee`, `status`, `priority`, `updatedAt`)

Recommended: Current set (`id`, `title`, `assignee`, `status`, `priority`, `updatedAt`)
:::
