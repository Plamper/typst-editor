const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')
const source = readFileSync('web/js/features/projects.js', 'utf8')
function node(tag, cls, text) { // just enough DOM for structured dialog bodies
  return { tag, cls, text: text == null ? '' : String(text), children: [], append(...kids) { this.children.push(...kids) },
    all: function () { return [this.text, ...this.children.map(k => k.all())].filter(Boolean).join(' ') } }
}
function setup(extra = {}) {
  const c = vm.createContext({ el: node, wsShown: '', lastOwn: [], lastShared: [], docId: 'd', docProject: 'p', openN: 1, openingDoc: false, activeFile: '', docResReadonly: false,
    flushTab: async () => true, flushTpl: async () => true, loadTpl: async () => {},
    loadProjectFiles: async () => true, fileUrl: (path, project = 'p') => '/api/projects/' + project + '/files/' + path, docFolder: '',
    refTo: path => path, sidebar: async () => {}, sidebarFresh: async () => {}, t: x => x, toast: () => {}, tabRemapEntry: () => {}, tabRemapPrefix: () => {}, ...extra })
  vm.runInContext(source, c)
  return c
}

test('a new project file opens under the normalized server path', async () => {
  let opened, put
  const c = setup({ chooseFileType: async () => '.typ', ask: async () => 'Änderungen',
    fileStart: () => '', shut: new Set(), saveShut: () => {}, projects: [{ id: 'p', documents: [{ id: 'd' }] }],
    putFile: async url => { put = url; return { path: '_nderungen.typ' } } })
  c.openProjectEntry = async (_p, _doc, name) => { opened = name }
  await c.newProjectResource('p')
  assert.equal(put, '/api/projects/p/files/Änderungen.typ')
  assert.equal(opened, '_nderungen.typ')
})

test('deleting a missing file reports the race without issuing a write', async () => {
  let writes = 0, message
  const c = setup({ ask: async () => true, toast: value => { message = value },
    api: async method => { if (method !== 'GET') writes++; return { files: [] } } })
  await c.deleteProjectEntry({ id: 'p' }, 'gone.typ')
  assert.equal(writes, 0)
  assert.equal(message, 'files.tplGone')
  await c.deleteProjectEntry(undefined, 'gone.typ')
  assert.equal(message, 'projects.contextGone')
})

test('deleting a file trashes the version the list shows', async () => {
  const calls = []
  const c = setup({ ask: async () => true, queueRender: () => {}, api: async (method, url) => { calls.push([method, url]); return { files: [{ path: 'img/a.png', version: 'v7' }] } } })
  await c.deleteProjectEntry({ id: 'p' }, 'img/a.png')
  assert.deepEqual(calls.map(x => x.join(' ')), ['GET /api/projects/p/files', 'DELETE /api/projects/p/files/img/a.png?version=v7'])
})

test('rename confirmation lists references and moves with the preview version, fixing references', async () => {
  const prompts = [], writes = []
  const c = setup({ ask: async (label, opts) => { prompts.push(opts?.body ? opts.body.all() : label); return opts?.noInput ? true : 'new.typ' },
    api: async (_method, url, body) => {
      if (url.endsWith('-preview')) return { path: 'new.typ', version: 'v1', references: ['Doc/main: old.typ'], changes: [{ in: 'Doc/main', old: 'old.typ', new: 'new.typ' }] }
      writes.push([url, body]); return { path: 'new.typ' }
    }, filesDirty: false, tabSig: '', queueRender: () => {} })
  await c.renameProjectEntry({ id: 'p' }, 'old.typ')
  assert.ok(prompts[1].includes('Doc/main') && prompts[1].includes('old.typ') && prompts[1].includes('new.typ'))
  assert.equal(writes[0][0], '/api/projects/p/files-move')
  assert.equal(JSON.stringify(writes[0][1]), JSON.stringify({ path: 'old.typ', target: 'new.typ', version: 'v1', fix_refs: true }))
})

test('late rename completion cannot reset a different document draft', async () => {
  let finish
  const c = setup({ ask: async (_label, opts) => opts?.noInput ? true : 'new.typ',
    api: async (_method, url) => url.endsWith('-preview') ? { path: 'new.typ', version: 'v1', references: [], changes: [] } : new Promise(r => { finish = r }),
    queueRender: () => assert.fail('new document must remain untouched'), switchTab: async () => assert.fail('no switch in another document') })
  const pending = c.renameProjectEntry({ id: 'p' }, 'old.typ')
  while (!finish) await new Promise(r => setImmediate(r))
  c.docId = 'other'; c.openN = 2; c.activeFile = 'old.typ'; c.tabDirty = true
  finish({ path: 'new.typ' }); await pending
  assert.equal(c.activeFile, 'old.typ')
  assert.equal(c.tabDirty, true)
})

test('a renamed open file tab reopens under its new path', async () => {
  const switches = []
  const c = setup({ activeFile: 'old.typ', ask: async (_label, opts) => opts?.noInput ? true : 'new.typ',
    api: async (_method, url) => url.endsWith('-preview') ? { path: 'new.typ', version: 'v1', references: [], changes: [] } : { path: 'new.typ' },
    queueRender: () => {}, switchTab: async name => { switches.push(name); c.activeFile = name; return true } })
  await c.renameProjectEntry({ id: 'p' }, 'old.typ')
  assert.deepEqual(switches, ['', 'new.typ'])
})
test('legacy document fallback and library permissions exclude guests and readers', () => {
  const c = setup({ lastOwn: [{ id: 'd', project_id: 'p' }] })
  assert.equal(c.projectEntries({ id: 'p' }).documents.length, 1)
  for (const role of ['guest', 'reviewer']) assert.equal(c.projectEditable({ role }), false)
  assert.equal(c.projectEditable({ role: 'editor' }), true)
  assert.equal(c.projectEditable({ role: 'editor', can_edit_library: false }), false)
})
test('private module insertion waits for copied snapshot and uses returned name', async () => {
  let finish, inserted
  const c = setup({ ask: async (_label, options) => options?.noInput ? true : 'renamed.typ',
    api: async (_method, url) => url.endsWith('pull-preview') ? { preview: 'token' } : new Promise(r => { finish = r }),
    resLine: x => '#include "' + x.name + '"', addTpl: x => { inserted = x }, refTo: path => '../' + path, docFolder: 'Chapters' })
  const pending = c.insertPersonalResource({ name: 'private.typ' })
  while (!finish) await Promise.resolve()
  assert.equal(inserted, undefined)
  finish({ name: 'copied.typ' }); await pending
  assert.equal(inserted, '#include "../copied.typ"') // the copied file is quoted as the open text reaches it
})
test('personal pull keeps its collection folder or follows the target folder', async () => {
  let body
  const c = setup({ api: async (_m, url, sent) => {
    if (url.endsWith('pull-preview')) return { preview: 'token' }
    body = sent; return { name: sent.name }
  } })
  assert.equal(await c.pullLibrary({ source_scope: 'personal', source: 'module.typ', folder: 'MeineOrdner' }, { scope: 'project', project_id: 'p' }), 'MeineOrdner/module.typ')
  assert.equal(body.name, 'MeineOrdner/module.typ')
  assert.equal(await c.pullLibrary({ source_scope: 'personal', source: 'module.typ', folder: 'MeineOrdner' }, { scope: 'project', project_id: 'p' }, 'Ziel'), 'Ziel/module.typ')
  assert.equal(body.name, 'Ziel/module.typ')
})
test('snapshot collision only offers rename or cancel, never overwrites', async () => {
  const calls = [], answers = [null]
  const c = setup({ ask: async () => answers.shift(), api: async (_method, url, body) => {
    calls.push({ url, body }); return { collisions: ['taken.typ'] }
  } })
  assert.equal(await c.pullLibrary({ source_scope: 'personal', source: 'taken.typ' }, { scope: 'project', project_id: 'p' }), null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/library/pull-preview')
  assert.equal(calls[0].body.overwrite, undefined)
})
test('copy completion cannot insert into another active file', async () => {
  const c = setup({ resLine: () => '', addTpl: () => assert.fail('wrong file') })
  c.pullLibrary = async () => { c.activeFile = 'other.typ'; return 'a.typ' }
  await c.insertPersonalResource({ name: 'a.typ' })
})
test('project share uses project membership and omits document invites', async () => {
  const share = readFileSync('web/js/88-share-offline.js', 'utf8')
  const load = share.slice(share.indexOf('async function loadShares()'), share.indexOf('function roleSel('))
  const calls = []
  const c = setup({ shareN: 0, renderShares: () => {}, api: async (_m, url) => { calls.push(url); return { role: 'owner', members: [] } } })
  vm.runInContext(load, c); await c.loadShares()
  assert.deepEqual(calls, ['/api/projects/p', '/api/docs/d'])
  c.docProject = ''; await c.loadShares()
  assert.equal(calls[2], '/api/docs/d')
  assert.match(share, /const shareUrl = project \? `\/api\/projects\/\$\{project\}\/members`/)
  assert.ok(share.indexOf('if (project) return') < share.indexOf("t('share.inviteTitle')"))
})
test('project actions use standard icons and never expose drawer membership', () => {
  const paint = source.slice(source.indexOf('function paintProjects'), source.indexOf('async function newProjectDoc'))
  assert.match(paint, /ICO_PLUS/); assert.match(paint, /ICO_EDIT/); assert.match(paint, /ICO_TRASH/); assert.doesNotMatch(paint, /ICO_MORE/); assert.match(paint, /projectMenu\(p, '', add\)/)
  assert.doesNotMatch(paint, /projectMembers|projects\.members/)
  assert.match(source, /b\.title = label; b\.setAttribute\('aria-label', label\)/)
})

test('project share preserves document-only guests without granting project membership', async () => {
  const share = readFileSync('web/js/88-share-offline.js', 'utf8')
  const load = share.slice(share.indexOf('async function loadShares()'), share.indexOf('function roleSel('))
  const c = setup({ shareN: 0, renderShares: () => {}, api: async (_m, url) => url.includes('/projects/')
    ? { role: 'owner', members: [{ username: 'member', role: 'editor' }] }
    : { shares: [{ username: 'member', role: 'reviewer' }, { username: 'guest', role: 'reviewer' }] } })
  vm.runInContext(load, c); await c.loadShares()
  assert.equal(c.shares.length, 2)
  assert.equal(c.shares[0].doc_id, undefined)
  assert.equal(c.shares[1].username, 'guest')
  assert.equal(c.shares[1].doc_id, 'd')
  assert.match(share, /s\.doc_id \? `\/api\/docs\/\$\{s\.doc_id\}\/share` : shareUrl/)
})

test('pull retries every colliding source mapping and submits refreshed preview', async () => {
  const calls = [], answers = ['root-new.typ', 'left.typ', 'right.typ', true]
  const c = setup({ ask: async () => answers.shift(), api: async (_m, url, body) => {
    calls.push({ url, body: JSON.parse(JSON.stringify(body)) })
    if (calls.length === 1) return { files: [{ source: 'dir/root.typ', name: 'root.typ' }, { source: 'a/shared.typ', name: 'shared.typ' }, { source: 'b/shared.typ', name: 'shared.typ' }], collisions: ['root.typ', 'shared.typ'] }
    return url.endsWith('pull-preview') ? { collisions: [], preview: 'fresh' } : { name: body.name }
  } })
  assert.equal(await c.pullLibrary({ source_scope: 'project', source: 'dir/root.typ' }, { scope: 'personal' }), 'root-new.typ')
  assert.equal(calls[1].body.name, 'root-new.typ')
  assert.deepEqual(calls[1].body.renames, { 'a/shared.typ': 'left.typ', 'b/shared.typ': 'right.typ' })
  assert.equal(calls[2].body.preview, 'fresh')
  assert.equal(calls[2].body.overwrite, undefined)
})

test('personal pull defaults to basename and collision cancel never copies', async () => {
  let requested
  const c = setup({ ask: async () => null, api: async (_m, url, body) => { requested = body.name; return { collisions: [body.name] } } })
  assert.equal(await c.pullLibrary({ source: 'nested/module.typ' }, { scope: 'personal' }), null)
  assert.equal(requested, 'module.typ')
})

test('dependency rename cancellation aborts pull', async () => {
  const answers = [null], calls = []
  const c = setup({ ask: async () => answers.shift(), api: async (_m, url) => { calls.push(url); return { files: [{ source: 'dep.typ', name: 'dep.typ' }], collisions: ['dep.typ'] } } })
  assert.equal(await c.pullLibrary({ source: 'root.typ' }, { scope: 'personal' }), null)
  assert.deepEqual(calls, ['/api/library/pull-preview'])
})

test('copying a project file to the personal modules pulls it from its project under its base name', async () => {
  const calls = []
  const c = setup({ projects: [], tabSig: '', queueRender: () => {}, ask: async (_label, options) => options.noInput ? true : options.value,
    api: async (_m, url, body) => { calls.push({ url, body }); return url.endsWith('-preview') ? { preview: 'token' } : { name: body.name } } })
  await c.copyFileToPersonal('source-project', 'nested/a.typ')
  assert.deepEqual(calls.map(x => x.url), ['/api/library/pull-preview', '/api/library/pull'])
  assert.equal(calls[0].body.source_project_id, 'source-project')
  assert.equal(calls[0].body.source, 'nested/a.typ')
  assert.equal(calls[0].body.name, 'a.typ')
})

test('navigation during pull preview aborts before confirmation and copy', async () => {
  const calls = []
  const c = setup({ ask: async () => 'a.typ', api: async (_m, url) => { calls.push(url); c.openN++; return {} } })
  assert.equal(await c.pullLibrary({ source: 'a.typ' }, { scope: 'personal' }), null)
  assert.equal(calls.length, 1)
})


test('sidebar callers share one request and schedule one follow-up', async () => {
  const docs = readFileSync('web/js/60-docs.js', 'utf8')
  const wrapper = docs.slice(docs.indexOf('let sidePending'), docs.indexOf('async function refreshSidebar'))
  let release, calls = 0, renameOpen = null
  const gate = new Promise(resolve => { release = resolve }), timers = []
  const c = vm.createContext({ document: { querySelector: () => renameOpen, body: { classList: { contains: () => false } } }, window: {},
    refreshSidebar: async () => { calls++; await gate },
    setTimeout: fn => { timers.push(fn); return timers.length }, clearTimeout: () => {} })
  vm.runInContext(wrapper, c)
  const first = c.sidebar(), second = c.sidebar(), third = c.sidebar()
  assert.equal(first, second); assert.equal(second, third); assert.equal(calls, 1)
  release(); await first
  assert.equal(timers.length, 1)
  await timers[0](); assert.equal(calls, 2)
  renameOpen = {}
  await c.sidebar()
  assert.equal(c.window.__sidebarDeferred, true); assert.equal(calls, 2)
})


test('project tabs list only what was opened: documents and project files', () => {
  const files = readFileSync('web/js/80-files-images.js', 'utf8')
  const fn = files.slice(files.indexOf('function projectTabEntry('), files.indexOf('const tabErrs'))
  const c = setup({ window: {}, projects: [{ id: 'p', documents: [{ id: 'd' }, { id: 'other' }],
    files: [{ path: 'image.png' }, { path: 'data/data.csv' }, { path: 'closed.png' }] }],
    lastFiles: [{ path: 'image.png' }, { path: 'closed.png' }], tabName: k => k })
  vm.runInContext(fn, c)
  vm.runInContext("openTabs = ['d:d', 'd:other', 'f:image.png', 'f:data/data.csv', 'r:unused.typ', 'f:gone.png', 'f:d/image.png']", c)
  assert.deepEqual(Array.from(c.tabItems()), ['', '@doc/other', 'image.png', 'data/data.csv'])
  assert.equal(c.projectTabEntry('data/data.csv').document, 'd')
  assert.equal(c.projectTabEntry('data/data.csv').name, 'data/data.csv')
})


test('dropping a file on another project keeps its path without any picker', async () => {
  const source = { id: 'p', role: 'owner' }, target = { id: 'target', documents: [{ id: 'first' }, { id: 'second' }] }, calls = []
  const c = setup({ docId: '', ask: () => assert.fail('no name dialog for drop'), askPick: () => assert.fail('no target document dialog'),
    api: async (_method, url, body) => { calls.push({ url, body }); return {} }, filesDirty: false })
  await c.transferProjectEntry(source, { kind: 'file', name: 'img/image.png' }, true, target, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].body.target_doc_id, undefined)
  assert.equal(calls[0].body.target_name, 'img/image.png')
})

test('history remains project-wide for modules and read-only project members', () => {
  const history = readFileSync('web/js/84-history.js', 'utf8')
  const fn = history.slice(0, history.indexOf('// --- History'))
  const c = setup({ projects: [{ id: 'p', role: 'reviewer' }], docResReadonly: true, activeFile: 'module.typ' })
  vm.runInContext(fn, c)
  assert.equal(c.historyUrl(), '/api/projects/p/snapshots')
  c.projects[0].role = 'guest'
  assert.equal(c.historyUrl(), '/api/docs/d/snapshots')
})

test('preview keeps compiling the document beside text and binary file tabs, but not for a personal module', async () => {
  const preview = readFileSync('web/js/50-preview.js', 'utf8')
  const fn = preview.slice(preview.indexOf('async function render()'), preview.indexOf('async function renderDirect'))
  let started = 0
  const c = setup({ window: {}, tplName: '', activeFile: 'lib/module.typ', renderN: 0, $: () => ({}), pvBar: () => { started++; throw new Error('stop') } })
  vm.runInContext(fn, c)
  await assert.rejects(c.render(), /stop/)
  c.activeFile = 'image.png'
  await assert.rejects(c.render(), /stop/)
  assert.equal(started, 2)
  c.tplName = 'personal.typ'
  await c.render()
  assert.equal(started, 2)
})


test('file download menu follows the active extension and omits document exports', () => {
  const ui = readFileSync('web/js/ui-layer.js', 'utf8')
  const fn = ui.slice(ui.indexOf('  function exportItems()'), ui.indexOf('  var DEF ='))
  const button = { dataset: { extension: 'png', kind: 'file' } }
  const c = vm.createContext({ $: () => button, t: (key, params) => key + (params?.ext || ''),
    it: (label, run, options) => ({ label, run, options }), shown: () => true, click: () => {} })
  vm.runInContext(fn, c)
  assert.equal(c.exportItems().length, 2)
  assert.equal(c.exportItems()[0].label, 'menu.dlFile.png')
  button.dataset.extension = 'csv'
  assert.equal(c.exportItems()[0].label, 'menu.dlFile.csv')
  button.dataset.kind = 'document'; button.dataset.extension = 'typ'
  assert.equal(c.exportItems().length, 5)
})

test('rail shortcuts open a collapsed section and never close an open one', () => {
  const ui = readFileSync('web/js/ui-layer.js', 'utf8')
  const fn = ui.slice(ui.indexOf('  function section(hid)'), ui.indexOf('  var RAIL ='))
  let expanded = false, clicks = 0, scrolls = 0
  const heading = { getAttribute: () => String(expanded), click: () => assert.fail('header is not the toggle'),
    querySelector: () => ({ click: () => { expanded = true; clicks++ } }), scrollIntoView: () => scrolls++ }
  const c = vm.createContext({ expand: () => {}, $: () => heading, setTimeout: fn => fn() })
  vm.runInContext(fn, c)
  c.section('trashH'); c.section('trashH')
  assert.equal(expanded, true); assert.equal(clicks, 1); assert.equal(scrolls, 2)
})


test('repeated CSV sidebar clicks share one pending open', async () => {
  let finish, switches = 0
  const c = setup({ window: { changeSession: {} },
    switchTab: name => { switches++; return new Promise(r => { finish = () => { c.activeFile = name; r(true) } }) } })
  const first = c.openProjectEntry({ id: 'p' }, 'd', 'data.csv')
  const second = c.openProjectEntry({ id: 'p' }, 'd', 'data.csv')
  assert.equal(first, second)
  assert.equal(switches, 1)
  finish(); await first
  await c.openProjectEntry({ id: 'p' }, 'd', 'data.csv')
  assert.equal(switches, 1)
})


test('empty trash sends one bulk request for twelve entries and never opens a document', async () => {
  const nodes = new Map(), writes = []
  const node = () => ({ style: {}, children: [], dataset: {}, setAttribute: () => {}, appendChild(n) { this.children.push(n) },
    append(...ns) { this.children.push(...ns) }, replaceChildren() { this.children = [] } })
  const c = vm.createContext({ $: id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id) },
    el: node, icoBtn: node, t: key => key, kb: () => {}, sidebarDropTarget: () => {}, sidebarDrag: () => {},
    secShut: new Set(), docId: 'active', activeFile: '', ICO_UNDO: '', ICO_X: '', ICO_MORE: '',
    searchOn: () => false, searchFilters: {}, searchFold: new Set(), searchEmpty: node,
    searchMatch: () => false, searchContent: () => 0, searchTextEl: (cls, text) => node(cls, text),
    searchHitBadge: () => {}, searchFindQ: () => '', findWith: () => {},
    ask: async () => true, sidebar: async () => {}, reanchorSideMenu: () => {}, closeView: () => assert.fail('active document must stay open'),
    openDoc: () => assert.fail('deletion must not open a document'), toast: message => assert.fail(message),
    api: async (method, url) => { writes.push([method, url]); return { documents: [] } } })
  const docs = readFileSync('web/js/60-docs.js', 'utf8')
  vm.runInContext(docs.slice(docs.indexOf('let trashEntryId ='), docs.indexOf("$('q').oninput")), c)
  c.paintTrash(Array.from({ length: 12 }, (_, i) => ({ id: 'trash' + i, title: 'Old ' + i })))
  await nodes.get('trashH').children[1].sideMenuItems()[0].run()
  assert.deepEqual(writes, [['DELETE', '/api/trash']])
})


test('expanding a project chevron unfolds it in place without opening a document', async () => {
  const fn = source.slice(source.indexOf('    const toggle = async () =>'), source.indexOf('    if (only) {'))
  const opened = []
  const c = vm.createContext({ key: 'project:p', p: { id: 'p' }, shut: new Set(), entries: { documents: [{ id: 'first' }, { id: 'second' }] },
    searching: false, searchFold: new Set(), docId: '', tplName: '', saveShut: () => {}, paintOwn: () => {}, paintShared: () => {},
    lastShared: [], openDoc: async id => opened.push(id), matchMedia: () => ({ matches: false }) })
  vm.runInContext(fn + '; globalThis.toggleProject = toggle', c)
  await c.toggleProject()
  assert.deepEqual(opened, [])
  assert.equal(c.shut.has('open:p'), true)
})

test('opening a project swaps the full sidebar for its panel, going home brings it back', () => {
  const docs = readFileSync('web/js/60-docs.js', 'utf8')
  const fn = docs.slice(docs.indexOf('let wsShown ='), docs.indexOf('function paintOwn()'))
  const cls = new Set(), attrs = {}, cleared = []
  const c = vm.createContext({ docId: '', docProject: '', activeFile: '', tplName: '', trashEntryId: '', projects: [{ id: 'p' }, { id: 'q' }], mobile: false, searching: false,
    document: { body: { classList: { contains: k => cls.has(k), add: k => cls.add(k), remove: k => cls.delete(k), toggle: (k, on) => on ? cls.add(k) : cls.delete(k) } } },
    $: id => id === 'navToggle' ? { setAttribute: (k, v) => { attrs[k] = v } } : { replaceChildren() { cleared.push(id) }, setAttribute() {}, value: '' } })
  c.matchMedia = () => ({ get matches() { return c.mobile } })
  c.t = k => k
  c.setTimeout = f => f()
  c.requestAnimationFrame = f => f()
  c.searchOn = () => c.searching
  vm.runInContext(fn + '; globalThis.sync = syncWs; globalThis.shown = () => wsShown', c)
  const open = (doc, project, file = '') => { c.docId = doc; c.docProject = project; c.activeFile = file; c.sync() }

  c.sync(); assert.equal(cls.has('noside'), false) // start page: the full sidebar
  open('d1', 'p'); assert.equal(cls.has('noside'), true); assert.equal(c.shown(), 'p'); assert.equal(attrs['aria-pressed'], 'true')
  cls.add('wsoff'); open('d1', 'p', 'refs.bib'); assert.equal(c.shown(), '') // a tab switch keeps a folded panel folded
  cls.delete('noside'); open('d2', 'p'); assert.equal(c.shown(), 'p') // opened from the full list: back to the panel
  cls.delete('noside'); c.searching = true; open('d3', 'q'); assert.equal(cls.has('noside'), false) // a search keeps its hits in view
  c.searching = false; open('', ''); assert.equal(cls.has('noside'), false); assert.equal(cls.has('ws'), false); assert.deepEqual(cleared.slice(-2), ['wsHead', 'wsFiles'])
  open('', 'q'); assert.equal(cls.has('ws'), true); assert.equal(c.shown(), 'q') // empty project (no doc yet) still opens its panel
  // clicking an empty project from All projects: closeView() resets wsAt, then setSide(false, true) opens the panel (must not collapse)
  open('', ''); assert.equal(cls.has('noside'), false)
  c.docId = ''; c.docProject = 'q'; c.activeFile = ''
  cls.add('noside'); cls.delete('wsoff'); vm.runInContext("wsAt = docProject + '/' + docId + '/' + activeFile", c); c.sync()
  assert.equal(cls.has('wsoff'), false); assert.equal(cls.has('wson'), true); assert.equal(c.shown(), 'q')
  open('', ''); cls.add('noside'); open('d1', 'p'); assert.equal(c.shown(), ''); open('', ''); assert.equal(cls.has('noside'), true) // a sidebar folded before stays folded
  cls.delete('noside'); cls.delete('wsoff'); open('d1', 'p'); assert.equal(c.shown(), 'p')
  cls.add('wsoff'); cls.add('modon'); c.tplName = 'm.typ'; open('', '') // a module is its own context: the modules panel stays, the project stays loaded
  assert.equal(cls.has('modon'), true); assert.equal(cls.has('ws'), true); assert.equal(c.shown(), '')
  cls.delete('wsoff'); cls.delete('modon'); c.sync(); assert.equal(c.shown(), 'p') // the rail brings the project panel back
  c.tplName = ''; c.trashEntryId = 't1'; cls.add('wsoff'); cls.add('trashon'); open('', ''); assert.equal(cls.has('ws'), true) // same for a trash peek
  c.trashEntryId = ''; open('', ''); assert.equal(cls.has('ws'), false); assert.equal(cls.has('trashon'), true) // home unloads it, the trash panel stays
  cls.delete('trashon')
  cls.delete('noside'); cls.delete('wsoff'); open('d1', 'p'); c.mobile = true; c.sync(); assert.equal(cls.has('noside'), true) // phones: no panel and the drawer stays shut
})

test('the full list keeps projects folded until opened; the panel project is never unfolded there', () => {
  const c = setup({ wsShown: 'p', shut: new Set() })
  c.revealProject('p'); assert.equal(c.shut.has('open:p'), false) // shown in the project panel already
  const folded = id => vm.runInContext(`projectFolded(${JSON.stringify(id)})`, c) // const: not a context property
  assert.equal(folded('q'), true)
  c.revealProject('q'); assert.equal(c.shut.has('open:q'), true); assert.equal(folded('q'), false)
})

test('rail view buttons open/switch without collapsing; only toggle collapses and restores', () => {
  const ui = readFileSync('web/js/ui-layer.js', 'utf8')
  const railCode = ui.slice(ui.indexOf('  var RAIL ='), ui.indexOf('  document.querySelectorAll(\'[data-rail]\')'))
  const calls = []
  const cls = new Set(['ws'])
  const c = vm.createContext({
    body: { classList: { contains: k => cls.has(k), add: k => cls.add(k) } },
    window: { setSide: (m, w, s) => calls.push(['setSide', m, w, s]), goHome: () => calls.push(['home']), toast: m => calls.push(['toast', m]) },
    t: k => k,
    click: id => calls.push(['click', id]),
    section: id => calls.push(['section', id]),
    expand: () => calls.push(['expand']),
    $: () => null,
    setTimeout: f => f(),
    setTheme: m => calls.push(['theme', m]),
    effective: () => 'light',
  })
  vm.runInContext(railCode + '; globalThis.RAIL = RAIL', c)
  assert.equal('search' in c.RAIL, false)
  c.RAIL.toggle(); assert.deepEqual(calls.pop(), ['click', 'navToggle'])
  c.RAIL.ws(); assert.deepEqual(calls.pop(), ['setSide', false, true, undefined])
  c.RAIL.docs(); assert.deepEqual(calls.pop(), ['section', 'ownH'])
  c.RAIL.modules(); assert.deepEqual(calls.pop(), ['setSide', false, false, 'modules'])
  c.RAIL.trash(); assert.deepEqual(calls.pop(), ['setSide', false, false, 'trash'])
  c.RAIL.home(); assert.deepEqual(calls.pop(), ['home'])
  cls.delete('ws'); c.RAIL.ws(); assert.deepEqual(calls.pop(), ['toast', 'shell.wsNone']) // on home: ws button shows a message instead of opening an empty panel
})

test('project switcher gives own and shared projects distinct icons', () => {
  const src = readFileSync('web/js/features/projects.js', 'utf8')
  const helper = src.slice(src.indexOf('function projectIcon'), src.indexOf('function projectEditable'))
  const start = src.indexOf('const pick = icoBtn(\'wsPick\'')
  const end = src.indexOf('const name = el(\'span\', \'wsName\')')
  const snippet = helper + '\n' + src.slice(start, end)
  const p = { id: 'p1', title: 'Current', role: 'owner' }
  const projects = [
    p,
    { id: 'p2', title: 'Own B', role: 'owner', owner: 'me' },
    { id: 'p3', title: 'Shared C', role: 'editor', owner: 'alice' },
  ]
  const pick = { title: '', dataset: {}, setAttribute() {} }
  const c = vm.createContext({
    p, projects,
    svgI: d => `<svg>${d}</svg>`,
    icoBtn: () => pick,
    t: k => k,
    lastEdited: () => '',
    openProject: () => {},
  })
  vm.runInContext(snippet, c)
  const items = pick.sideMenuItems()
  assert.equal(items.length, 2)
  assert.equal(items[0].label, 'Own B')
  assert.match(items[0].icon, /^<svg>/)
  assert.equal(items[1].label, 'Shared C')
  assert.match(items[1].icon, /^<svg>/)
  assert.notEqual(items[0].icon, items[1].icon)
  assert.equal(items[1].title, 'Shared C (alice)')
})

test('outline chevrons collapse subsections without jumping and stay out of search hits', () => {
  const src = readFileSync('web/js/70-comments-popovers.js', 'utf8')
  const code = src.slice(src.indexOf('const olShut ='), src.indexOf('function wc()'))
  const node = (tag, cls = '', text = '') => ({
    tag, className: cls, textContent: text, children: [], attrs: {},
    setAttribute(k, v) { this.attrs[k] = v },
    getAttribute(k) { return this.attrs[k] },
    hasAttribute(k) { return k in this.attrs },
    appendChild(n) { this.children.push(n); return n },
    replaceChildren() { this.children = [] },
    hasChildNodes() { return this.children.length > 0 },
  })
  const box = node('div', '', ''), jumps = []
  const headings = [
    { level: 1, title: 'Intro', line: 1 },
    { level: 2, title: 'Overview', line: 3 },
    { level: 3, title: 'Detail', line: 5 },
    { level: 1, title: 'Methods', line: 10 },
    { level: 2, title: 'Overview', line: 12 },
    { level: 3, title: 'Setup', line: 14 },
  ]
  const c = vm.createContext({
    $: id => id === 'ol' ? box : null,
    document: { createElement: tag => node(tag) },
    el: (tag, cls, text) => node(tag, cls, text),
    searchTextEl: (cls, text) => node('span', cls, text),
    t: k => k,
    kb: () => {},
    docId: 'd1', activeFile: '', tplName: '', searching: false,
    searchOn: () => c.searching,
    searchFilters: { outline: true },
    searchMatch: text => text.includes('Detail'),
    getT: () => '',
    srcHeadings: () => headings,
    syncShow: s => s,
    pvOlMatch: (_t, at) => at,
    pvOutline: headings.map((_, i) => ({ page: i })),
    posOfLine: (_t, line) => line,
    cmJump: pos => jumps.push(pos),
  })
  vm.runInContext(code + '; globalThis.paintOutline = paintOutline', c)
  const titles = () => box.children.map(r => r.children.find(x => x.className === 't').textContent)
  const foldOf = i => box.children[i].children.find(x => x.className === 'olFold')

  c.paintOutline()
  assert.deepEqual(titles(), ['Intro', 'Overview', 'Detail', 'Methods', 'Overview', 'Setup'])
  assert.ok(foldOf(0) && foldOf(1) && !foldOf(2)) // only parents get chevrons

  let stopped = false
  foldOf(4).onclick({ stopPropagation() { stopped = true } }) // collapse Methods -> Overview
  assert.equal(stopped, true); assert.deepEqual(jumps, [])
  assert.deepEqual(titles(), ['Intro', 'Overview', 'Detail', 'Methods', 'Overview'])

  foldOf(0).onclick({ stopPropagation() {} }) // collapse Intro; duplicate Overview under Methods stays collapsed
  assert.deepEqual(titles(), ['Intro', 'Methods', 'Overview'])
  assert.equal(foldOf(0).attrs['aria-expanded'], 'false')
  assert.equal(box.children[1].children.find(x => x.className === 'pg').textContent, '4') // page number preserved

  c.searching = true; c.paintOutline() // search still reveals hits inside collapsed sections
  assert.deepEqual(titles(), ['Detail'])
  assert.equal(foldOf(0), undefined)

  c.searching = false; c.docId = 'd2'; c.paintOutline() // switching documents resets collapsed state
  assert.deepEqual(titles(), ['Intro', 'Overview', 'Detail', 'Methods', 'Overview', 'Setup'])
})
