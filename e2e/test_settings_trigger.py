"""Settings trigger: rail avatar opens the account menu (Settings + Sign out), and Settings has Sign out."""
from helpers import create_doc, open_settings, register
from playwright.sync_api import expect


def test_rail_avatar_menu_opens_settings_and_has_sign_out(page):
    register(page, "e2e_settings_rail")
    create_doc(page, "Settings rail doc")
    page.click("#navToggle")
    rail = page.locator("#railAv")
    menu = page.locator('#menu[data-name="rail-account"]')
    pop = page.locator("#setPop")
    expect(rail).to_be_visible()
    expect(rail).to_have_attribute("aria-haspopup", "menu")
    expect(rail).to_have_attribute("aria-expanded", "false")
    expect(page.locator("#userBox")).to_be_hidden()

    page.click("#railAv")
    expect(menu).to_be_visible()
    expect(rail).to_have_attribute("aria-expanded", "true")
    expect(menu.locator(".mAcct")).to_contain_text("e2e_settings_rail")
    expect(menu.locator("button")).to_have_count(2)

    menu.locator("button").first.click()
    expect(pop).to_be_visible()
    expect(pop.locator(".setOut")).to_be_visible()

    pop.locator(".sTop button").first.click()
    expect(pop).not_to_be_visible()
    expect(rail).to_have_attribute("aria-expanded", "false")


def test_open_settings_helper_works_from_sidebar(page):
    register(page, "e2e_settings_area")
    create_doc(page, "Settings doc")
    pop = open_settings(page)
    expect(pop).to_be_visible()
