const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const read = f => fs.readFileSync(f, 'utf8')
const between = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); return src.slice(i, j < 0 ? src.length : j) }
const login = read('web/js/96-login-actions.js')
const docs = read('web/js/60-docs.js')
const files = read('web/js/80-files-images.js')
const fn = (src, head) => { const i = src.indexOf(head); assert.ok(i >= 0, head); return src.slice(i, src.indexOf('\n}', i) + 2) } // a top-level function up to its closing brace

test('closing a live tab never force-saves its Yjs snapshot over the room', () => {
  const calls = [], handlers = {}
  const c = vm.createContext({ handlers, fetch: (url, o) => calls.push([url, o]), addEventListener: (ev, fn) => { handlers[ev] = fn },
    prov: { wsconnected: true }, synced: true, ydoc: {}, ytext: { toString: () => 'live text' }, docId: 'd1', docRole: 'owner', openedTrashed: false,
    tplName: '', tplDirty: false, tabDirty: false, activeFile: '', fileLive: null, localStorage: { removeItem() {} }, lsSet() {},
    $: () => ({ textContent: 'Saving…' }), t: k => k })
  vm.runInContext(between(login, "addEventListener('pagehide'", 'function oidcErrMsg'), c)
  handlers.pagehide()
  assert.deepEqual(calls, [])
})

test('an explicit save never escalates a 409 to force on its own; the retry stays bound to its document', async () => {
  const posts = [], toasts = []
  const c = vm.createContext({ window: {}, docId: 'd1', tplName: '', activeFile: '', synced: true, docRole: 'owner', ytext: { toString: () => 'x' },
    prov: { wsconnected: true }, navigator: { onLine: true }, saveT: 0, tplT: 0, clearTimeout() {}, wsLive: () => true, t: k => k,
    $: () => ({}), toast: (msg, fn) => toasts.push(fn),
    api: async (m, u, body) => { posts.push(body); const e = new Error('conflict'); e.status = 409; throw e } })
  vm.runInContext(fn(docs, 'async function saveNow('), c)
  await c.saveNow(false, false)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].force, undefined)
  vm.runInContext("docId = 'd2'", c)
  toasts[0]()
  assert.equal(posts.length, 1) // another document is open now: the stale retry does nothing
})

const preview = read('web/js/50-preview.js')
const pvCtx = (files, fetch) => {
  const c = vm.createContext({ docId: 'doc', docProject: 'p', openN: 1, docMain: () => '/__doc__.typ', fileUrl: p => p, renderMediaChips() {}, queueTabs() {},
    updateProjectFontMeta() {}, lastMedia: '', docResReadonly: false, tabSig: '', console: { warn() {} }, filesDirty: false, filesAt: Date.now(), FILES_TTL: 15000,
    lastFiles: files, fileCache: new Map(), activeFile: '', tabDirty: false, fetch, api: async () => ({ files }), pvFileSig: n => n, pvBibSig: '', bibKeys: [],
    TextDecoder, Uint8Array, liveTab: () => false, t: (_k, a) => a.name, setTimeout: f => f() })
  vm.runInContext(between(preview, 'async function pvFiles()', 'async function shadowAll('), c)
  return c
}

test('a preview fetch never overwrites bytes written while it was in flight', async () => {
  let answer
  const c = pvCtx([{ path: 'm.typ', version: 'v1' }], () => new Promise(r => { answer = r }))
  const run = c.pvFiles()
  await new Promise(r => setImmediate(r))
  const live = { version: 'v1', bytes: new Uint8Array([9]) }
  c.fileCache.set('m.typ', live) // the live module text arrived meanwhile
  answer({ ok: true, arrayBuffer: async () => new Uint8Array([1]).buffer })
  await run
  assert.equal(c.fileCache.get('m.typ'), live)
})

test('a late 404 from a reopened document does not evict a file from the current list', async () => {
  let answer
  const files = [{ path: 'x.typ', version: 'v1' }]
  const c = pvCtx(files, () => answer ? Promise.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) }) : new Promise(r => { answer = r }))
  const run = c.pvFiles()
  await new Promise(r => setImmediate(r))
  c.openN = 2 // navigation while the request ran
  c.api = async () => { throw new Error('offline') } // the list refresh cannot heal it
  answer({ ok: false, status: 404 })
  await run
  assert.deepEqual(c.lastFiles.map(f => f.path), ['x.typ'])
})

test('a finished upload only inserts where it was started', () => {
  const c = vm.createContext({ docId: 'A', openN: 1, activeFile: '', window: {} })
  const same = vm.runInContext(files.split('\n').find(l => l.startsWith('const uploadHere')) + '\nuploadHere', c)()
  assert.equal(same(), true)
  c.activeFile = 'm.typ'; assert.equal(same(), false)
  c.activeFile = ''; c.docId = 'B'; c.openN = 2; assert.equal(same(), false)
  c.docId = 'A'; c.window.changeSession = {}; assert.equal(same(), false)
})

const inbox = read('web/js/features/inbox.js')
const inboxCtx = extra => {
  const posts = []
  const c = vm.createContext({ posts, window: {}, docId: 'cur', docProject: 'p0', activeFile: '', hidePops() {}, loadInbox() {}, toast() {}, t: k => k,
    lastOwn: [{ id: 'd1', project_id: 'p1' }], lastShared: [], api: async (m, u) => { if (m === 'POST') posts.push(u); return { base: 's', snapshots: [] } },
    openChanges: async () => {}, ...extra })
  vm.runInContext(fn(inbox, 'async function inboxLeaveSession(') + fn(inbox, 'async function goInbox(') + fn(inbox, 'async function openProjectChanges('), c)
  return c
}

test('an inbox click marks the notification read only when its destination opened', async () => {
  const stay = inboxCtx({ openDoc: async () => {} }) // a draft prompt answered with Stay: nothing opens
  await stay.goInbox({ id: 'n1', type: 'mention', doc_id: 'd1', project_id: 'p1', ref: 'c1' })
  assert.deepEqual(stay.posts, [])
  const session = inboxCtx({ window: { changeSession: {} }, endChangeSession: async () => false, openDoc: async () => { throw new Error('must not open') } })
  await session.goInbox({ id: 'n2', type: 'changes', project_id: 'p1' })
  assert.deepEqual(session.posts, []) // declined leaving the session: no dialog, no read, no seen
  const ok = inboxCtx({ openDoc: async id => { ok.docId = id; ok.docProject = 'p1' } })
  await ok.goInbox({ id: 'n3', type: 'share', doc_id: 'd1', project_id: 'p1' })
  assert.deepEqual(ok.posts, ['/api/notifications/n3/read'])
})

const zz = read('web/js/features/zz-change-packages.js')

test('a proposal fetched for project A never starts a session in project B', async () => {
  const calls = []
  const c = vm.createContext({ docProject: 'B', openedTrashed: false, window: {}, sessionStarting: false, synced: true, api: async u => calls.push(u) })
  vm.runInContext(fn(zz, 'async function startChangeSession('), c)
  assert.equal(await c.startChangeSession({ id: 'p1', files: [] }, 'A'), undefined)
  assert.deepEqual(calls, [])
})

test('proposal navigation follows click order, not the order the preflights answer', async () => {
  const opened = [], pending = {}
  const c = vm.createContext({ window: { changeSession: { project: 'p' } }, opened,
    openDoc: async id => opened.push(id), sessionActivate: async () => {}, endChangeSession: async () => true,
    api: (m, u) => new Promise(r => { pending[u.split('/').pop()] = () => r({ project_id: 'p' }) }) })
  vm.runInContext(between(zz, 'const sessionOriginalOpenDoc', 'const sessionOriginalOpenTpl'), c)
  const a = c.openDoc('A'), b = c.openDoc('B')
  pending.B(); await b
  pending.A(); await a
  assert.deepEqual(opened, ['B'])
})

test('the document stash restore only writes into the document editor', () => {
  const src = docs.slice(docs.indexOf("toast(t('docs.stashFound'), async"), docs.indexOf("toast(t('docs.stashRestored'))"))
  assert.match(src, /activeFile && !await switchTab\(''\)/)
  assert.match(src, /activeFile \|\| window\.changeSession \|\| window\.suggestionDraft\) return/)
})

test('a module stash never lands in a proposal that shows the same path', () => {
  const toasts = [], saves = []
  const c = vm.createContext({ activeFile: 'a.typ', docId: 'd', window: { changeSession: {} }, tabDirty: false, Date, getT: () => 'server',
    localStorage: { getItem: () => JSON.stringify({ t: Date.now(), c: 'server plus' }), removeItem() {} }, toast: (m, fn) => toasts.push(fn), t: k => k,
    fileStashKey: (d, k) => d + k, setT() { saves.push('setT') }, queueFileSave() { saves.push('save') }, queueRender() {} })
  vm.runInContext(fn(files, 'function offerFileStash('), c)
  c.offerFileStash('d', 'a.typ')
  toasts[0]()
  assert.deepEqual(saves, [])
})

test('a save conflict that answers after another document opened offers nothing for it', async () => {
  const toasts = [], save = { textContent: '' }
  let reject
  const c = vm.createContext({ window: {}, docId: 'A', tplName: '', activeFile: '', synced: true, docRole: 'owner', ytext: { toString: () => 'x' },
    prov: { wsconnected: true }, navigator: { onLine: true }, saveT: 0, tplT: 0, clearTimeout() {}, wsLive: () => true, t: k => k,
    $: () => save, toast: (msg, fn) => toasts.push(fn),
    api: () => new Promise((_, r) => { reject = r }) })
  vm.runInContext(fn(docs, 'async function saveNow('), c)
  const run = c.saveNow(false, false)
  vm.runInContext("docId = 'B'; prov = { wsconnected: true }", c)
  reject(Object.assign(new Error('conflict'), { status: 409 }))
  await run
  assert.deepEqual(toasts, [])
  assert.equal(save.textContent, '')
})

test('a proposal notification stays unread when its proposal did not open', async () => {
  const declined = inboxCtx({ openTopPackage: async () => false, docProject: 'p1' })
  await declined.goInbox({ id: 'n4', type: 'proposal', project_id: 'p1', ref: 'pkg' })
  assert.deepEqual(declined.posts, [])
  const opened = inboxCtx({ openTopPackage: async () => true })
  await opened.goInbox({ id: 'n5', type: 'proposal', project_id: 'p1', ref: 'pkg' })
  assert.deepEqual(opened.posts, ['/api/notifications/n5/read'])
})

test('closing a connected tab stashes text the socket has not sent yet', () => {
  const stash = {}, handlers = {}
  const c = vm.createContext({ handlers, fetch() {}, addEventListener: (ev, fn) => { handlers[ev] = fn },
    prov: { wsconnected: true, ws: { bufferedAmount: 12 } }, synced: true, ydoc: {}, ytext: { toString: () => 'last words' }, docId: 'd1', docRole: 'owner', openedTrashed: false,
    tplName: '', tplDirty: false, tabDirty: false, activeFile: '', fileLive: null, localStorage: { removeItem() {} }, lsSet: (k, v) => { stash[k] = JSON.parse(v).c },
    $: () => ({ textContent: 'docs.saved' }), t: k => k })
  vm.runInContext(between(login, "addEventListener('pagehide'", 'function oidcErrMsg'), c)
  handlers.pagehide()
  assert.deepEqual(stash, { 'typst-pending-d1': 'last words' })
})
