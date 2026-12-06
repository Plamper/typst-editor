# Contributing

Thanks for helping! This project aims to stay small enough to read in one sitting, so please keep changes focused.

## Quick start

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt -r requirements-dev.txt
make dev          # runs the app on http://127.0.0.1:8978 with ./data
make check        # lint + type check + tests + frontend build check
```

`make help` lists all targets.

## Repository layout

| Path | What lives there |
|---|---|
| `backend/main.py` | App factory: lifespan, middleware, exception handlers, router registration |
| `backend/routers/` | HTTP/WebSocket endpoints, one module per area (`auth`, `docs`, `files`, `share`, ...) |
| `backend/deps.py`, `backend/services/` | Shared helpers: auth dependency, access checks, locks, quota, snapshots, ... |
| `backend/schemas.py` | Request models |
| `web/` | **Source of the frontend** (see `web/README.md`) |
| `index.html` | Generated single-file frontend, not committed (`python web/build.py`) |
| `cm-build/`, `vendor-cm.js` | CodeMirror bundle and its build |
| `tests/` | Backend tests (`pytest`) |
| `e2e/` | Browser smoke tests (Playwright, opt-in, not part of the default `pytest` run) |

## Frontend changes

Edit files under `web/` (CSS in `web/css/`, JavaScript in `web/js/`, markup in `web/index.shell.html`), then:

```bash
python web/build.py          # regenerate index.html (not committed)
```

## Tests

```bash
pytest -q -n auto            # backend tests, no browser needed
node --test tests/js/*.cjs   # frontend unit tests (first: cd cm-build && npm ci)
pip install -r requirements-e2e.txt && playwright install chromium
pytest e2e -q -n 4     # browser smoke tests (own server per worker; needs outbound internet for the Typst compiler CDN)
```

Every behaviour change needs a test. Bug fixes should come with a regression test.

### Use the cheapest test that catches the bug

- Logic that needs no browser goes into `tests/` (backend) or `tests/js/` (frontend functions with `node:test`). Those tests take milliseconds. A browser test takes 5 to 20 seconds on every CI run.
- Write an `e2e/` test only for what needs a real browser: focus, layout, rendering, or several clients at once. Extend the feature's existing test file instead of adding a new one. Create test data through the API (`page.request`), not by clicking through the UI.
- Parametrize only over cases that run different code. A full matrix of inputs belongs in a unit test.

### Tests must not be flaky

CI never reruns failed tests. Do not add `pytest-rerunfailures`, retry loops around assertions, or a rerun of the job. A test that fails without a real bug is itself a bug: fix it before merging. Most flaky e2e tests so far were real race conditions in the app, so check the app first.

- Wait for a condition, never for a fixed time. Use `expect(...)` or `page.wait_for_function(...)`. A fixed sleep is too short on a loaded runner and wastes time on a fast one. `wait_for_timeout` is only allowed to show that something does *not* happen, with a comment that says what. `tests/test_e2e_rules.py` caps the number of fixed sleeps. The cap can go down, never up.
- Do not assert a value you read once while it can still change. `assert loc.is_visible()`, `inner_text()` or `evaluate(...)` right after an action reads a state the app may not have reached yet. Use `expect(loc)` or wait for the state first.
- Wait for the app's ready signals before you act. The helpers in `e2e/helpers.py` already do this: `register()` and `login()` wait until the sidebar is painted, `put_source()` waits for the live sync, `still()` waits until the preview has no compile running and stopped scrolling, and `preview_click()` also waits for the page's text index and the click mapping. If a test needs a new signal, add a `window.__...` test hook to the app instead of a sleep.
- For buttons that only show on hover, use `hover_click()`: a sidebar repaint can move the row away from the mouse.
- Run every new or changed e2e test 16 times under load before you push: 4 rounds of 4 parallel runs, each with its own server. All 16 must pass.

  ```bash
  for round in 1 2 3 4; do for i in 1 2 3 4; do pytest -q -p no:cacheprovider "e2e/test_file.py::test_name" & done; wait; done
  ```

- Backend tests run in parallel (`pytest -n auto`). Do not use fixed ports, shared files outside `tmp_path`, or global state that another test reads.

## Style

- Code, comments, commit messages, docs and UI strings are **English**.
- Python: `ruff check` and `mypy` must pass (see `pyproject.toml`). Formatting is not enforced.
- Keep modules under ~600 lines; split by responsibility rather than growing a file.
- Database changes are **append-only migrations** (`_migrate_vN` at the end of `backend/db.py`), never edits to old ones.
- No new runtime dependencies without discussion; the default deployment stays one container.

## Pull requests

1. Open an issue first for larger changes or new features.
2. Keep the PR small and focused; describe the *why*.
3. Make sure `make check` passes.
4. Security problems: **do not** open a PR or issue, see [SECURITY.md](SECURITY.md).

By contributing you agree that your contribution is licensed under the project's Apache-2.0 license.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).
