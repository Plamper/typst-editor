"""Keys limited to one project or to a folder in it."""
import pytest
from conftest import login, register_user
from test_agent import Agent, doc, make_agent, project


def scoped(c, scope, mode="direct"):
    r = c.post("/api/keys", json={"name": "scoped", "role": "editor", "mode": mode, "scope": scope})
    assert r.status_code == 200, r.text
    return Agent(c, r.json()["key"]), r.json()


@pytest.fixture()
def two(c):
    register_user(c, "alice")
    pid = project(c, "Thesis")
    doc(c, pid, "Main", "= Main")
    doc(c, pid, "Ch3", "= Ch3", folder="Chapters")
    other = project(c, "Private")
    doc(c, other, "Secret", "top secret")
    return c, pid


def test_project_scope_hides_everything_else(two):
    c, _ = two
    a, made = scoped(c, "/Thesis")
    assert made["scope"] == "/Thesis"
    assert [e["path"] for e in a("ls")["entries"]] == ["/Thesis"]
    assert a.fail("read", path="/Private/Secret")["code"] == "not_found"
    assert a.fail("ls", path="/.templates")["code"] == "forbidden"
    assert a.fail("ls", path="/.trash")["code"] == "forbidden"
    assert a.fail("write", path="/NewProject")["code"] == "forbidden"
    assert all(not h["path"].startswith("/Private") for h in a("search", query="secret")["hits"])
    a("write", path="/Thesis/Main", content="= New", force=True)


def test_folder_scope_writes_only_inside(two):
    c, _ = two
    a, made = scoped(c, "/Thesis/Chapters")
    assert made["scope"] == "/Thesis/Chapters/"
    assert "= Main" in a("read", path="/Thesis/Main")["content"]
    a("edit", path="/Thesis/Chapters/Ch3", edits=[{"old": "= Ch3", "new": "= Chapter 3"}])
    a("write", path="/Thesis/Chapters/Sub/Ch4", content="= Ch4")
    a("write", path="/Thesis/Chapters/fig.typ", content="#let x = 1")
    for name, args in [("edit", {"path": "/Thesis/Main", "edits": [{"old": "= Main", "new": "x"}]}),
                       ("write", {"path": "/Thesis/Other", "content": "x"}),
                       ("delete", {"path": "/Thesis/Main"}),
                       ("delete", {"path": "/Thesis/Chapters/"}),
                       ("move", {"path": "/Thesis/Chapters/Ch3", "to": "/Thesis/Ch3"}),
                       ("move", {"path": "/Thesis/Chapters/", "to": "/Thesis/Kapitel/"}),
                       ("upload", {"path": "/Thesis/logo.png"}),
                       ("propose", {"project": "/Thesis", "ops": [{"op": "edit", "path": "/Thesis/Main", "edits": [{"old": "= Main", "new": "x"}]}]})]:
        e = a.fail(name, **args)
        assert e["code"] == "forbidden" and "/Thesis/Chapters/" in e["message"], (name, e)
    assert a.fail("move", path="/Thesis", to="/Renamed")["code"] == "forbidden"
    assert "= Main" in a("read", path="/Thesis/Main")["content"]
    a("comment", path="/Thesis/Main", text="looks good", line=1)


def test_folder_scope_proposes_inside_in_shared_projects(two):
    c, _ = two
    a, _ = scoped(c, "/Thesis/Chapters", mode="propose")
    out = a("edit", path="/Thesis/Chapters/Ch3", edits=[{"old": "= Ch3", "new": "= Chapter 3"}])
    assert out.get("proposal")
    assert a.fail("edit", path="/Thesis/Main", edits=[{"old": "= Main", "new": "x"}])["code"] == "forbidden"


def test_scoped_key_rest_and_listing(two):
    c, _ = two
    a, _ = scoped(c, "/Thesis/Chapters")
    bearer = {"Authorization": f"Bearer {a.key}"}
    assert c.get("/api/keys", headers=bearer).status_code == 403
    assert c.post("/api/keys", json={"name": "wider", "role": "editor", "mode": "direct"}, headers=bearer).status_code == 403
    assert {k["scope"] for k in c.get("/api/keys").json()["keys"]} == {"/Thesis/Chapters/"}
    for bad in ("/Nope", "/Thesis/Main", "/Thesis/Nope/"):
        assert c.post("/api/keys", json={"name": "x" + str(len(bad)), "scope": bad}).status_code == 400


def test_folder_scope_never_rewrites_references_outside(two):
    c, _ = two
    a, _ = scoped(c, "/Thesis/Chapters")
    a("write", path="/Thesis/Chapters/fig.typ", content="#let x = 1")
    a("write", path="/Thesis/Chapters/Ch3", content='#import "fig.typ": x', force=True)
    make_agent(c, name="claude")("write", path="/Thesis/Main", content='#import "Chapters/fig.typ": x', force=True)
    e = a.fail("move", path="/Thesis/Chapters/fig.typ", to="/Thesis/Chapters/fig2.typ")
    assert e["code"] == "forbidden" and e["texts"] == ["/Thesis/Main"]
    assert a.fail("propose", project="/Thesis", ops=[{"op": "move", "path": "/Thesis/Chapters/fig.typ", "to": "/Thesis/Chapters/fig2.typ"}])["code"] == "forbidden"
    a("move", path="/Thesis/Chapters/fig.typ", to="/Thesis/Chapters/fig2.typ", fix_refs=False)
    assert "Chapters/fig.typ" in a("read", path="/Thesis/Main")["content"]


def test_scoped_key_keeps_to_its_own_packages(two):
    c, _ = two
    other = make_agent(c, mode="propose", name="claude")
    pkg = other("edit", path="/Thesis/Main", edits=[{"old": "= Main", "new": "= Intro"}])["proposal"]
    a, _ = scoped(c, "/Thesis/Chapters", mode="propose")
    assert a.fail("edit", path="/Thesis/Chapters/Ch3", edits=[{"old": "= Ch3", "new": "x"}], package=pkg)["code"] == "forbidden"
    assert a.fail("delete", path=f"/Thesis/.proposals/{pkg}")["code"] == "forbidden"
    mine = a("edit", path="/Thesis/Chapters/Ch3", edits=[{"old": "= Ch3", "new": "x"}])["proposal"]
    a("delete", path=f"/Thesis/.proposals/{mine}")


def test_scoped_key_never_snapshots_private_templates(two):
    c, _ = two
    owner = make_agent(c, name="claude")
    owner("write", path="/.templates/tpl.typ", content="#let t = 1")
    a, _ = scoped(c, "/Thesis/Chapters")
    a("write", path="/Thesis/Chapters/New", content='#import "/tpl.typ": t')
    assert "/Thesis/tpl.typ" not in {e["path"] for e in owner("ls", path="/Thesis", depth=0)["entries"]}
    owner("write", path="/Thesis/Other", content='#import "/tpl.typ": t')  # an unscoped key still gets the snapshot
    assert "/Thesis/tpl.typ" in {e["path"] for e in owner("ls", path="/Thesis", depth=0)["entries"]}


def test_scoped_moves_honour_fix_refs_and_conversions(two):
    c, _ = two
    a, _ = scoped(c, "/Thesis/Chapters")
    a("write", path="/Thesis/Chapters/Sub/fig.typ", content="#let x = 1")
    make_agent(c, name="claude")("write", path="/Thesis/Main", content='#import "Chapters/Sub/fig.typ": x\n#include "Chapters/Ch3.typ"', force=True)
    assert a.fail("move", path="/Thesis/Chapters/Sub/", to="/Thesis/Chapters/Sub2/")["code"] == "forbidden"
    a("move", path="/Thesis/Chapters/Sub/", to="/Thesis/Chapters/Sub2/", fix_refs=False)
    assert a.fail("move", path="/Thesis/Chapters/Ch3", to="/Thesis/Chapters/chapter3.typ")["texts"] == ["/Thesis/Main"]
    main = a("read", path="/Thesis/Main")["content"]
    assert '"Chapters/Sub/fig.typ"' in main and '"Chapters/Ch3.typ"' in main


def test_scoped_proposed_conversion_is_not_fenced(two):
    c, _ = two
    make_agent(c, name="claude")("write", path="/Thesis/Main", content='#include "Chapters/Ch3.typ"', force=True)
    a, _ = scoped(c, "/Thesis/Chapters", mode="propose")
    assert a("move", path="/Thesis/Chapters/Ch3", to="/Thesis/Chapters/ch3.typ").get("proposal")


def test_scoped_fence_uses_real_folders_and_file_names(two):
    from backend.services import project_files
    c, pid = two
    a, _ = scoped(c, "/Thesis/Chapters")
    a("write", path="/Thesis/Chapters/Sub/fig.typ", content="#let x = 1")
    doc(c, pid, "Chapters/Main", '#import "Chapters/Sub/fig.typ": x')  # a root document whose title holds a slash
    assert a.fail("move", path="/Thesis/Chapters/Sub/", to="/Thesis/Chapters/Sub2/")["code"] == "forbidden"
    doc(c, pid, "Draft: Notes", "= Draft", folder="Chapters")
    mid = project_files.clean("Chapters/Draft: Notes.typ", new=False)
    make_agent(c, name="claude")("write", path="/Thesis/Main", content=f'#include "{mid}"', force=True)
    assert a.fail("move", path="/Thesis/Chapters/Draft: Notes", to="/Thesis/Chapters/notes.typ")["texts"] == ["/Thesis/Main"]


def test_scoped_key_cannot_take_over_a_revoked_namesakes_packages(two):
    c, _ = two
    old = c.post("/api/keys", json={"name": "bot", "role": "editor", "mode": "propose"}).json()
    pkg = Agent(c, old["key"])("edit", path="/Thesis/Main", edits=[{"old": "= Main", "new": "= Intro"}])["proposal"]
    assert c.delete(f"/api/keys/{old['id']}").status_code == 200
    new = c.post("/api/keys", json={"name": "bot", "role": "editor", "mode": "propose", "scope": "/Thesis/Chapters"}).json()
    assert Agent(c, new["key"]).fail("delete", path=f"/Thesis/.proposals/{pkg}")["code"] == "forbidden"


def test_scope_must_name_a_real_folder_and_names_match_exactly(two):
    c, pid = two
    doc(c, pid, "X", "= X", folder="DraftA1/Sub")
    assert c.post("/api/keys", json={"name": "wild", "scope": "/Thesis/Draft_1"}).status_code == 400  # "_" is no wildcard
    scoped_lower = c.post("/api/keys", json={"name": "ägent", "role": "editor", "mode": "propose", "scope": "/Thesis"}).json()
    upper = c.post("/api/keys", json={"name": "Ägent", "role": "editor", "mode": "propose"}).json()
    pkg = Agent(c, upper["key"])("edit", path="/Thesis/Main", edits=[{"old": "= Main", "new": "= Intro"}])["proposal"]
    assert Agent(c, scoped_lower["key"]).fail("delete", path=f"/Thesis/.proposals/{pkg}")["code"] == "forbidden"


def test_scope_folder_wins_over_same_named_doc_and_old_names_stay_put(two):
    c, pid = two
    doc(c, pid, "Chapters", "= root doc named like the folder")
    made = c.post("/api/keys", json={"name": "slash", "scope": "/Thesis/Chapters/"})
    assert made.status_code == 200 and made.json()["scope"] == "/Thesis/Chapters/"
    assert Agent(c, made.json()["key"])("read", path="/Thesis/Main/")["content"] == "= Main"  # MCP paths keep their old precedence
    a = Agent(c, made.json()["key"])
    assert c.put(f"/api/projects/{pid}/files/Chapters/. fig.typ", content=b"#let x = 1").status_code == 200  # stored as "Chapters/ fig.typ"
    e = a.fail("move", path="/Thesis/Chapters/ fig.typ", to="/Thesis/Chapters/fig2.typ")
    assert e["code"] == "forbidden" and "old-style" in e["message"]


def test_scoped_key_never_redirects_a_project_name(c):
    register_user(c, "alice")
    project(c, "Report")
    register_user(c, "bob")
    pid = project(c, "Report")
    doc(c, pid, "Main", "= Bob")
    assert c.post(f"/api/projects/{pid}/members", json={"username": "alice", "role": "editor"}).status_code == 200
    login(c, "alice")
    a, _ = scoped(c, "/Report@bob")
    assert a.fail("read", path="/Report/Main")["code"] == "not_found"  # alice's own Report, outside the scope
    assert a("read", path="/Report@bob/Main")["content"] == "= Bob"


def test_scope_folder_wins_over_same_named_file(two):
    c, pid = two
    assert c.put(f"/api/projects/{pid}/files/Chapters", content=b"a file named like the folder").status_code == 200
    made = c.post("/api/keys", json={"name": "slash", "scope": "/Thesis/Chapters/"})
    assert made.status_code == 200 and made.json()["scope"] == "/Thesis/Chapters/"


def test_folder_scope_adds_folder_rows_only_below_its_folder(two):
    from backend import db
    c, pid = two
    doc(c, pid, "Deep", "= Deep", folder="A")  # A exists only implicitly
    a, _ = scoped(c, "/Thesis/A")
    a("write", path="/Thesis/A/B/")
    con = db.connect()
    try:
        rows = {r[0] for r in con.execute("SELECT path FROM project_folders WHERE project_id=?", (pid,))}
    finally:
        con.close()
    assert "A/B" in rows and "A" not in rows
    a("move", path="/Thesis/A/B/", to="/Thesis/A/C/")  # a folder move adds no ancestor rows either
    con = db.connect()
    try:
        rows = {r[0] for r in con.execute("SELECT path FROM project_folders WHERE project_id=?", (pid,))}
    finally:
        con.close()
    assert "A/C" in rows and "A" not in rows


def test_guest_scoped_key_learns_nothing_about_other_texts(two):
    c, pid = two
    ch3 = next(d["id"] for p in c.get("/api/projects").json()["projects"] for d in p["documents"] if d["title"] == "Ch3")
    register_user(c, "bob")
    login(c, "alice")
    assert c.post(f"/api/docs/{ch3}/share", json={"username": "bob", "role": "editor"}).status_code == 200
    login(c, "bob")
    a, _ = scoped(c, "/Thesis@alice/Chapters/")
    e = a.fail("move", path="/Thesis@alice/Chapters/Ch3", to="/Thesis@alice/Chapters/Sub/Ch3")
    assert e["code"] == "forbidden" and "texts" not in e and "members" in e["message"]
