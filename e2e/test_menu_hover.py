"""Menu hover: submenus close at once, row actions stay visible but untinted while a menu is open."""
from helpers import create_doc, full_sidebar, register
from playwright.sync_api import expect


def _token(page, name):
    return page.evaluate(
        """(name) => {
            const d = document.createElement('div')
            d.style.backgroundColor = `var(${name})`
            d.style.color = `var(${name})`
            document.body.appendChild(d)
            const cs = getComputedStyle(d)
            const out = { bg: cs.backgroundColor, color: cs.color }
            d.remove()
            return out
        }""",
        name,
    )


def test_hovering_another_item_closes_the_submenu_immediately(page):
    register(page, "e2e_submenu_close")
    create_doc(page, "Submenu close")
    row = page.locator(":is(#own, #wsFiles) .doc").filter(has=page.locator(".t", has_text="Submenu close")).first
    row.hover()
    row.locator("button[data-side-menu]").click()
    menu = page.locator("#menu")
    expect(menu).to_be_visible()
    menu.locator("button").filter(has_text="Copy to").hover()
    expect(page.locator("#submenu")).to_be_visible()

    hidden = page.evaluate(
        """() => {
            const trash = [...document.querySelectorAll('#menu button')]
                .find(b => b.textContent.includes('Move to trash'))
            trash.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
            return document.querySelector('#submenu').hidden
        }"""
    )
    assert hidden  # no 400 ms leftover panel over the rows below


def test_row_actions_stay_visible_but_not_tinted_while_a_menu_is_open(page):
    register(page, "e2e_row_actions")
    create_doc(page, "Row actions")
    full_sidebar(page)  # the new row lands in the full list
    row = page.locator("aside .fhd.project").filter(has=page.locator("b", has_text="Row actions")).first
    row.hover()
    row.locator("button[data-side-menu]").click()
    menu = page.locator("#menu")
    expect(menu).to_be_visible()

    box = menu.bounding_box()
    assert box
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + 20)  # the pointer leaves the row
    response = page.request.post("/api/docs/create", data={"title": "Row actions refresh", "content": ""})
    assert response.ok, response.text()
    expect(page.locator("#nav .fhd.project b", has_text="Row actions refresh")).to_be_visible()  # the refresh replaced the row under the menu

    hover = _token(page, "--hover")
    buttons = row.locator("button.mini")
    assert buttons.count() >= 2
    active = row.locator('button[data-side-menu][aria-expanded="true"]')
    for i in range(buttons.count()):
        expect(buttons.nth(i)).to_be_visible()  # all row actions stay visible
    expect(active).to_have_css("background-color", hover["bg"])  # only the open one keeps the tint
    for i in range(buttons.count()):
        button = buttons.nth(i)
        if button.get_attribute("data-side-menu") is not None:
            continue
        expect(button).to_have_css("background-color", "rgba(0, 0, 0, 0)")
