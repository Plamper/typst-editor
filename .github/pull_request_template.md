## What and why

<!-- What changed and why. Link the issue if there is one (e.g. "Closes #123"). -->

## Screenshots

<!-- Optional. Before/after for visible UI changes. Delete if not applicable. -->

## Change size

<!--
Totals from `git diff --stat` by area, e.g. "3 files, +120 / -18".
Remove rows that do not apply. Keep the Total row.
-->

| Area | Files | Lines (+/-) |
| --- | --- | --- |
| Code (frontend + backend) | | |
| E2E (`e2e/`) | | |
| Tests (`tests/`) | | |
| Docs/README | | |
| Other | | |
| **Total** | | |

## Checklist

<!-- Check only what you actually did. Do not edit the lines. -->

- [ ] `make check` passes (lint, types, i18n, tests)
- [ ] Tests added or updated for behaviour changes
- [ ] Each new test is on the cheapest layer that catches the bug (unit before e2e)
- [ ] New or changed e2e tests passed 16 parallel runs and wait for conditions, not fixed time (CONTRIBUTING.md, Tests)
- [ ] Database changes are a new append-only migration
- [ ] Docs/README updated if needed
