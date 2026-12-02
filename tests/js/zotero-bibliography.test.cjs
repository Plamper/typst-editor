const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { pathToFileURL } = require('node:url')

async function bibliography(text, { folder = 'ch', staged = false, activeFile = '', files = {}, fileCache, lastFiles } = {}) {
  const { typstParser } = await import(pathToFileURL(path.resolve('vendor-cm.js')).href)
  const source = fs.readFileSync('web/js/80-files-images.js', 'utf8'), live = { text }, editor = { text }
  const edit = (buf, from, to, insert) => { buf.text = buf.text.slice(0, from) + insert + buf.text.slice(to) }
  const c = vm.createContext({ typstParser, window: staged ? { changeSession: {} } : {}, docFolder: folder, activeFile, docRole: 'owner', shadow: '',
    ...(fileCache ? { fileCache } : {}), ...(lastFiles ? { lastFiles } : {}),
    cachedText: p => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null),
    getT: () => editor.text, refTo: (p, d) => !d ? p : p.startsWith(d + '/') ? p.slice(d.length + 1) : '/' + p,
    ytext: { toString: () => live.text, delete: (at, n) => edit(live, at, at + n, ''), insert: (at, s) => edit(live, at, at, s) },
    ydoc: { transact: fn => fn() }, cm: { dispatch: ({ changes: { from, to, insert } }) => edit(editor, from, to, insert) } })
  vm.runInContext(source.slice(source.indexOf('const bibStaged ='), source.indexOf('const FILE_TYPES = [')), c)
  const fn = target => ({ ok: c.mainBibliography(target), live: live.text, editor: editor.text })
  fn.paths = () => [...vm.runInContext('docBibPaths()', c)]
  return fn
}

test('a further .bib joins the one bibliography call instead of adding a second', async () => {
  const add = async (text, target) => (await bibliography(text))(target).live
  assert.equal(await add('= A\n#bibliography("own.bib", style: "apa")\n', 'ch/live.bib'), '= A\n#bibliography(("own.bib", "live.bib"), style: "apa")\n')
  assert.equal(await add('#bibliography(("a.bib", /* b */ "b.bib",))', 'ch/c.bib'), '#bibliography(("a.bib", /* b */ "b.bib", "c.bib",))')
  assert.equal(await add('#bibliography(style: "apa", "a.bib")', 'ch/x.bib'), '#bibliography(style: "apa", ("a.bib", "x.bib"))')
  assert.equal(await add('#show: tpl.with(bibliography: bibliography("r.bib"))', 'ch/x.bib'), '#show: tpl.with(bibliography: bibliography(("r.bib", "x.bib")))')
  assert.equal(await add('= No sources', 'ch/x.bib'), '= No sources\n#bibliography("x.bib")\n')
})

test('comments, raw text, strings and other spellings of the same file are no second call', async () => {
  assert.deepEqual((await bibliography('#bibliography("../refs.bib")'))('refs.bib').live, '#bibliography("../refs.bib")')
  const text = '// #bibliography("a.bib")\n/* x /* y */ #bibliography("b.bib") */\n`#bibliography("c.bib")`\n#link("https://x.org") #bibliography("real.bib")'
  assert.equal((await bibliography(text))('ch/x.bib').live, text.replace('("real.bib")', '(("real.bib", "x.bib"))'))
})

test('calls this editor cannot extend stay untouched for the user', async () => {
  for (const text of [
    '#bibliography("/refs" + ".bib")',
    '#let src = "a.bib"\n#bibliography(src)',
    '#let unused() = bibliography("unused.bib")\n#bibliography("real.bib")',
    '#let refs = bibliography\n#refs("a.bib")',
    '#let refs = bibliography\n#bibliography("one.bib")\n#refs("two.bib")',
    '#if true { bibliography("a.bib") }',
  ]) {
    assert.deepEqual((await bibliography(text))('ch/x.bib'), { ok: false, live: text, editor: text })
  }
  const inc = '#include "refs.typ"\n= Body'
  assert.deepEqual((await bibliography(inc, { files: { 'ch/refs.typ': '#bibliography("own.bib")' } }))('ch/x.bib'), { ok: false, live: inc, editor: inc })
  assert.deepEqual((await bibliography(inc, { files: { 'ch/refs.typ': '#let refs = bibliography' } }))('ch/x.bib'), { ok: false, live: inc, editor: inc })
  const staleCache = new Map([['ch/refs.typ', { version: 'v1', bytes: new TextEncoder().encode('= Clean') }]])
  assert.deepEqual((await bibliography(inc, { files: { 'ch/refs.typ': '= Clean' }, fileCache: staleCache, lastFiles: [{ path: 'ch/refs.typ', version: 'v2' }] }))('ch/x.bib'), { ok: false, live: inc, editor: inc })
  const nested = '#include "sub/a.typ"\n= Body'
  assert.deepEqual((await bibliography(nested, { files: { 'ch/sub/a.typ': '#include "b.typ"', 'ch/sub/b.typ': '#bibliography("own.bib")' } }))('ch/x.bib'), { ok: false, live: nested, editor: nested })
  assert.deepEqual((await bibliography(nested, { files: {} }))('ch/x.bib'), { ok: false, live: nested, editor: nested }) // uncached include stays untouched
  const pkg = '#import "@preview/foo:0.1.0": *\n= Body'
  assert.deepEqual((await bibliography(pkg))('ch/x.bib'), { ok: false, live: pkg, editor: pkg }) // package import cannot be inspected
  const dyn = '#include path\n#bibliography("a.bib")'
  assert.deepEqual((await bibliography(dyn))('ch/x.bib'), { ok: false, live: dyn, editor: dyn }) // dynamic include blocks rewriting direct call too
  assert.deepEqual((await bibliography('#bibliography(("a.bib", "b.bib"))')).paths(), ['ch/a.bib', 'ch/b.bib'])
  assert.equal((await bibliography('#bibliography("a.bib")', { staged: true, activeFile: 'ch/mod.typ' }))('ch/x.bib').ok, false)
  const draft = (await bibliography('#bibliography("a.bib")', { staged: true }))('ch/x.bib') // a proposal edits through the editor, never the live text
  assert.deepEqual(draft, { ok: true, live: '#bibliography("a.bib")', editor: '#bibliography(("a.bib", "x.bib"))' })
})

test('parseBib skips top-level % comment lines and marks malformed field values invalid', () => {
  const src = fs.readFileSync('web/js/features/file-editors.js', 'utf8')
  const c = vm.createContext({})
  vm.runInContext(src.slice(src.indexOf('function parseBib('), src.indexOf('function bibField(')), c)
  const keys = [...vm.runInContext('parseBib("% @article{ghost, title={G}}\\n@article{real, title={R}}").map(e => e.key)', c)]
  assert.deepEqual(keys, ['real'])
  assert.equal(vm.runInContext('parseBib("@article{bad, title=, year={2024}}")[0].invalid', c), true)
  assert.equal(vm.runInContext('parseBib("@article{bad, title={A} year={2020}}")[0].invalid', c), true)
  assert.equal(vm.runInContext('parseBib("@article{ok, title={A} # { B}, year=2020}")[0].invalid', c), undefined)
})
