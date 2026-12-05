const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const src = fs.readFileSync('web/js/features/mobile-notice.js', 'utf8')
const fn = src.slice(src.indexOf('const isPhone'), src.indexOf('\n  try { if (localStorage'))
const isPhone = (userAgent, maxTouchPoints = 0) => vm.runInNewContext(fn + '\nisPhone()', { navigator: { userAgent, maxTouchPoints } })

const PHONES = {
  'iphone-safari': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  'iphone-chrome': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1',
  'pixel-chrome': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'android-firefox': 'Mozilla/5.0 (Android 13; Mobile; rv:121.0) Gecko/121.0 Firefox/121.0',
  'samsung-internet': 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36',
}
const NON_PHONES = { // [user agent, max touch points]
  'ipad-safari': ['Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', 5],
  'ipados-desktop-mode': ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', 5],
  'android-tablet': ['Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 5],
  'kindle-fire': ['Mozilla/5.0 (Linux; U; Android 9; en-us; KFONWI Build/PS7326.2979N) AppleWebKit/537.36 (KHTML, like Gecko) Silk/112.4.1 like Chrome/112.0.5615.213 Safari/537.36', 5],
  'macbook-safari': ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', 0],
  'windows-laptop': ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 0],
  'windows-touch-laptop': ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; Touch) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 10],
  'linux-desktop': ['Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0', 0],
  'chromebook': ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 10],
}

test('phones get the mobile warning', () => {
  for (const [name, ua] of Object.entries(PHONES)) assert.equal(isPhone(ua, 5), true, name)
})

test('tablets, iPadOS desktop mode, touch laptops and desktops never do', () => {
  for (const [name, [ua, touch]] of Object.entries(NON_PHONES)) assert.equal(isPhone(ua, touch), false, name)
})
