"""Phone-only mobile warning: phones see it, tablets and desktops never do."""
import pytest
from playwright.sync_api import expect

IPHONE_SAFARI = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
                 "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")
PIXEL_CHROME = ("Mozilla/5.0 (Linux; Android 13; Pixel 7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36")
IPAD_DESKTOP = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) "
                "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15")
WINDOWS_LAPTOP = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

# The full user-agent matrix (tablets, iPadOS desktop mode, touch laptops, Chromebooks) is unit-tested in
# tests/js/mobile-notice.test.cjs; two phones and two non-phones here prove the overlay itself.
# label, user agent, viewport, touch, max touch points
PHONES = [
    ("iphone-safari", IPHONE_SAFARI, (390, 844), True, 5),
    ("pixel-chrome", PIXEL_CHROME, (412, 915), True, 5),
]
NON_PHONES = [
    ("ipados-desktop-mode", IPAD_DESKTOP, (1024, 1366), True, 5),
    ("windows-laptop", WINDOWS_LAPTOP, (1440, 900), False, 0),
]


def _open(browser, base_url, user_agent, viewport, has_touch, max_touch):
    context = browser.new_context(base_url=base_url, user_agent=user_agent, locale="en-US",
                                  viewport={"width": viewport[0], "height": viewport[1]},
                                  has_touch=has_touch)
    page = context.new_page()
    page.add_init_script(
        f"Object.defineProperty(navigator, 'maxTouchPoints', {{ get: () => {max_touch} }})")
    page.goto("/")
    page.wait_for_function("window.__booted === true")
    return context, page


@pytest.mark.parametrize("label,user_agent,viewport,touch,max_touch", PHONES, ids=[p[0] for p in PHONES])
def test_phones_get_the_warning(browser, base_url, label, user_agent, viewport, touch, max_touch):
    context, page = _open(browser, base_url, user_agent, viewport, touch, max_touch)
    try:
        expect(page.locator("#mobileWarn")).to_be_visible()
        expect(page.locator("#mwHead")).to_have_text("This editor isn't built for phones")
        expect(page.locator("#mwBody")).to_have_text(
            "A mobile version is planned. Until then, it works best on a desktop.")
    finally:
        context.close()


@pytest.mark.parametrize("label,user_agent,viewport,touch,max_touch", NON_PHONES, ids=[p[0] for p in NON_PHONES])
def test_tablets_and_desktops_get_no_warning(browser, base_url, label, user_agent, viewport, touch, max_touch):
    context, page = _open(browser, base_url, user_agent, viewport, touch, max_touch)
    try:
        expect(page.locator("#mobileWarn")).to_be_hidden()
        expect(page.locator("#login")).to_be_visible()
    finally:
        context.close()


def test_warning_is_dismissed_or_saved_in_local_storage(browser, base_url):
    context, page = _open(browser, base_url, IPHONE_SAFARI, (390, 844), True, 5)
    try:
        notice = page.locator("#mobileWarn")
        expect(notice).to_be_visible()
        page.wait_for_function("document.activeElement && document.activeElement.id === 'mwCard'")
        assert page.evaluate("getComputedStyle(document.getElementById('mwCard')).outlineStyle") == "none"

        page.click("#mwProceed")
        expect(notice).to_be_hidden()
        assert page.evaluate("localStorage.getItem('typst_mobile_warn')") is None
        page.reload()
        page.wait_for_function("window.__booted === true")
        expect(notice).to_be_visible()  # plain continue is this visit only

        page.click("#mwNever")
        expect(notice).to_be_hidden()
        assert page.evaluate("localStorage.getItem('typst_mobile_warn')") == "0"
        page.reload()
        page.wait_for_function("window.__booted === true")
        expect(notice).to_be_hidden()  # remembered in this browser
        expect(page.locator("#login")).to_be_visible()
    finally:
        context.close()
