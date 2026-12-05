"""A project invite link brings a new person in; both then type into the same module file live."""
from playwright.sync_api import expect

from e2e.helpers import put_file, register


def _type_at_end(page, text):
    page.click("#cm .cm-content")
    page.keyboard.press("ControlOrMeta+End")
    assert page.evaluate("(t) => document.execCommand('insertText', false, t)", text)


def _wait_source(page, text):
    """Editor text without the peers' caret labels (widgets inside the lines)."""
    page.wait_for_function(r"""(t) => [...document.querySelectorAll('#cm .cm-line')].map(l => {
        const c = l.cloneNode(true); c.querySelectorAll('.peerW').forEach(x => x.remove()); return c.textContent
    }).join('\n') === t""", arg=text)


def test_invite_link_then_live_module(browser, base_url):
    a = browser.new_context(base_url=base_url, locale="en-US")
    b = browser.new_context(base_url=base_url, locale="en-US")
    try:
        alice, bob = a.new_page(), b.new_page()
        register(alice, "live_alice")
        api = alice.request
        pid = api.post("/api/projects", data={"title": "Thesis"}).json()["id"]
        did = api.post(f"/api/projects/{pid}/docs", data={"title": "Main", "content": '#include "chapter.typ"\n'}).json()["id"]
        assert put_file(api, pid, "chapter.typ", "Chapter one").ok
        alice.reload()
        alice.wait_for_function("window.__booted === true")
        group = alice.locator("aside .project-group").filter(has_text="Thesis").first
        group.locator(f'[data-package-key="document:{did}:"]').click()
        expect(alice.locator("#title")).to_have_text("Main")

        alice.click("#shareBtn")
        invite = alice.locator("#sharePop .readCreateRow").first
        invite.locator("select").select_option("editor")
        invite.locator("button").click()
        link = alice.locator("#sharePop .readLinkUrl").first
        expect(link).to_contain_text("/?join=")
        url = link.inner_text()
        expect(alice.locator("#invList > div")).to_have_count(1)

        bob.goto(url)
        bob.wait_for_function("window.__booted === true")
        expect(bob.locator("#joinNote")).to_be_visible()
        bob.click("#mode")
        expect(bob.locator("#inv")).to_be_hidden()  # the link itself admits the new account
        bob.fill("#u", "live_bob")
        bob.fill("#p", "pass1234pass")
        bob.click("#go")
        expect(bob.locator("#app")).to_be_visible()
        expect(bob.locator("#title")).to_have_text("Main")

        for page in (alice, bob):
            page.locator("#sharePop").evaluate("p => p.style.display = 'none'")
            page.locator("aside .project-group").filter(has_text="Thesis").first.locator('[data-package-key="file::chapter.typ"]').click()
            expect(page.locator("#tabs button.tab[aria-selected=true]")).to_have_attribute("title", "/chapter.typ")
            expect(page.locator("#cm .cm-content")).to_have_text("Chapter one")
        _type_at_end(alice, " from Alice")
        _wait_source(bob, "Chapter one from Alice")
        _type_at_end(bob, " and Bob")
        _wait_source(alice, "Chapter one from Alice and Bob")
        expect(alice.locator("#cm .peerName", has_text="live_bob")).to_be_visible()

        # a comment on the module reaches the other person's tab
        alice.click("#cm .cm-content")
        alice.keyboard.press("ControlOrMeta+Home")
        alice.keyboard.press("Shift+End")
        alice.click("#cNew")
        alice.fill("#popNew", "Is this chapter done?")
        alice.keyboard.press("Enter")
        expect(alice.locator("#cBadge")).to_be_visible()
        expect(bob.locator("#cBadge")).to_be_visible(timeout=20_000)
        bob.click("#cBadge")
        expect(bob.locator("#commentsPop")).to_contain_text("Is this chapter done?")
        bob.locator("#commentsPop").evaluate("p => p.style.display = 'none'")
        bob.locator("#tabs button.tab").first.click()  # back to the document text: its own (empty) comment list
        expect(bob.locator("#cBadge")).to_be_hidden()
        for _ in range(50):
            if api.get(f"/api/projects/{pid}/files/chapter.typ").text() == "Chapter one from Alice and Bob":
                break
            alice.wait_for_timeout(200)
        assert api.get(f"/api/projects/{pid}/files/chapter.typ").text() == "Chapter one from Alice and Bob"
    finally:
        a.close()
        b.close()
