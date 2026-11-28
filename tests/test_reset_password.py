import pytest
from conftest import register_user

from scripts import reset_password as reset


def test_reset_sets_new_password_and_ends_sessions(c):
    register_user(c, "alice")
    assert c.get("/api/me").status_code == 200
    assert reset.reset_password("ALICE", "brand-new-pw") == "alice"
    assert c.get("/api/me").status_code == 401
    c.cookies.clear()
    assert c.post("/api/login", json={"username": "alice", "password": "pass1234"}).status_code == 401
    assert c.post("/api/login", json={"username": "alice", "password": "brand-new-pw"}).status_code == 200


def test_reset_rejects_unknown_user_and_bad_length(c):
    register_user(c, "alice")
    with pytest.raises(SystemExit, match="unknown user"):
        reset.reset_password("nobody", "brand-new-pw")
    with pytest.raises(SystemExit, match="password"):
        reset.reset_password("alice", "short")
