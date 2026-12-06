"""Rules for the browser suite that a review misses easily (see CONTRIBUTING.md, Tests)."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Lower this when you remove a fixed sleep. Never raise it: wait for a condition instead.
MAX_FIXED_SLEEPS = 64


def _lines(paths):
    for path in paths:
        for no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            yield f"{path.relative_to(ROOT).as_posix()}:{no}", line


def test_e2e_adds_no_fixed_sleeps():
    sleeps = [at for at, line in _lines(sorted((ROOT / "e2e").glob("*.py"))) if re.search(r"wait_for_timeout\(|time\.sleep\(", line)]
    assert len(sleeps) <= MAX_FIXED_SLEEPS, (
        f"{len(sleeps)} fixed sleeps in e2e/, the cap is {MAX_FIXED_SLEEPS}. Wait for a condition instead "
        "(expect, wait_for_function, the helpers in e2e/helpers.py).")


def test_failed_tests_are_never_rerun():
    files = [ROOT / name for name in ("requirements-dev.txt", "requirements-e2e.txt", "pyproject.toml", "Makefile", ".github/workflows/ci.yml")]
    files += sorted((ROOT / "e2e").glob("*.py")) + [p for p in sorted((ROOT / "tests").glob("*.py")) if p.name != Path(__file__).name]
    reruns = [at for at, line in _lines(files) if re.search(r"rerunfailures|--reruns|pytest-retry|mark\.flaky", line)]
    assert not reruns, f"a flaky test gets fixed, not rerun: {reruns}"
