const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const src = fs.readFileSync('web/js/88-share-offline.js', 'utf8')
const checkInvite = src.slice(src.indexOf('function checkInvite('), src.indexOf("$('shareBtn').onclick"))

test('an ?invite= link opens sign-up with the code filled in, never submits, and leaves the address bar', () => {
  const inv = { value: '' }, urls = []
  const c = vm.createContext({ URLSearchParams, regMode: false, inv,
    location: { pathname: '/', search: '?invite=CODE123&join=tok' },
    history: { replaceState: (_s, _t, url) => urls.push(url) },
    $: id => id === 'inv' ? inv : { click() { c.regMode = true } } })
  vm.runInContext(checkInvite + '\ncheckInvite()', c)
  assert.equal(inv.value, 'CODE123')
  assert.equal(c.regMode, true)
  assert.deepEqual(urls, ['/?join=tok']) // the code leaves the URL, a join link stays for checkJoin
})
