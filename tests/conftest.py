"""Per-test isolation: temporary SQLite database and files directory."""
import os
import shutil
import tempfile
import time

import pytest
from fastapi.testclient import TestClient

# main initializes SQLite at import, before pytest can install its fixtures.
_IMPORT_DATA = tempfile.TemporaryDirectory(prefix="typst-tests-")
os.environ.setdefault("DATA_DIR", _IMPORT_DATA.name)

import backend.main as main  # noqa: E402
from backend import auth, db, deps, ratelimit, sync  # noqa: E402
from backend.services import fonts as fonts_svc  # noqa: E402

# 600k PBKDF2 rounds cost ~0.3s per register/login and dominated the suite;
# the round-count tests restore PROD_ROUNDS themselves.
PROD_ROUNDS = auth.CURRENT_ROUNDS
auth.CURRENT_ROUNDS = 10_000
auth.DUMMY_HASH = auth.DUMMY_HASH.replace(str(PROD_ROUNDS), "10000", 1)


def pytest_sessionstart(session):
    if os.environ.get("REQUIRE_TYPST") == "1" and not shutil.which("typst"):
        pytest.exit("Typst CLI is required for integration tests", returncode=1)


@pytest.fixture(autouse=True)
def _clear_ratelimit():
    ratelimit.clear()
    yield
    ratelimit.clear()


@pytest.fixture(autouse=True)
def _clear_sync():
    sync.rooms.clear()
    sync._sess_cache.clear()
    sync._quota_cache.clear()
    main._SIDEBAR_Q.clear()
    with main._DOC_LOCKS_GUARD:
        main._DOC_LOCKS.clear()
        main._EXPORT_LOCKS.clear()
    yield
    sync.rooms.clear()
    sync._sess_cache.clear()
    sync._quota_cache.clear()
    main._SIDEBAR_Q.clear()
    with main._DOC_LOCKS_GUARD:
        main._DOC_LOCKS.clear()
        main._EXPORT_LOCKS.clear()


@pytest.fixture()
def c(tmp_path, monkeypatch):
    monkeypatch.setenv("REGISTRATION", "open")  # Tests need open registration (Prod default is invite-only)
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "app.db")
    monkeypatch.setattr(deps, "FILES_DIR", tmp_path / "files")
    fonts_svc.clear_cache()
    db.init_db()
    with TestClient(main.app) as client:
        yield client
    fonts_svc.clear_cache()


def set_cookie(c, name, value):
    c.cookies.delete(name)
    c.cookies.set(name, value)


def register_user(c, name, pw="pass1234"):
    r = c.post("/api/register", json={"username": name, "password": pw})
    assert r.status_code == 200, r.text
    return r.json()


def login(c, name, pw="pass1234"):
    c.post("/api/logout")
    r = c.post("/api/login", json={"username": name, "password": pw})
    assert r.status_code == 200, r.text
    return r.json()


def make_doc(c, title="Doc", content="hi"):
    r = c.post("/api/docs/create", json={"title": title, "content": content})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def wait_for(pred, timeout=5.0, msg="condition not met"):
    deadline = time.monotonic() + timeout
    while True:
        try:
            if pred():
                return
        except Exception:
            pass  # transient error (e.g. httpx): retry until deadline
        if time.monotonic() >= deadline:
            raise AssertionError(msg)
        time.sleep(0.05)


def project_of(c, did):
    return c.get(f"/api/docs/{did}").json()["project_id"]


def put_file(c, pid, path, data=b"abc", **params):
    """PUT a project file (version/force as query params)."""
    return c.put(f"/api/projects/{pid}/files/{path}", content=data, params=params)
