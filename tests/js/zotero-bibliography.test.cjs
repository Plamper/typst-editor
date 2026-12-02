const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

function bibliography(text, { folder = 'ch', staged = false, activeFile = '' } = {}) {
  const source = fs.readFileSync('web/js/80-files-images.js', 'utf8')
  const c = vm.createContext({ window: staged ? { changeSession: {} } : {}, docFolder: folder, activeFile, docRole: 'owner', shadow: '',
    getT: () => text, refTo: (p, d) => !d ? p : p.startsWith(d + '/') ? p.slice(d.length + 1) : '/' + p })
  c.ytext = { toString: () => text, delete(at, n) { text = text.slice(0, at) + text.slice(at + n) }, insert(at, s) { text = text.slice(0, at) + s + text.slice(at) } }
  c.ydoc = { transact: fn => fn() }
  c.cm = { dispatch: ({ changes: { from, to, insert } }) => { text = text.slice(0, from) + insert + text.slice(to) } }
  vm.runInContext(source.slice(source.indexOf('const BIB_ANY ='), source.indexOf('const FILE_TYPES = [')), c)
  return path => ({ ok: c.mainBibliography(path), text })
}

test('a further .bib joins the one bibliography call instead of adding a second', () => {
  assert.deepEqual(bibliography('= A\n#bibliography("own.bib", style: "apa")\n')('ch/live.bib'),
    { ok: true, text: '= A\n#bibliography(("own.bib", "live.bib"), style: "apa")\n' })
  assert.equal(bibliography('#bibliography(("a.bib", "b.bib"))')('ch/c.bib').text, '#bibliography(("a.bib", "b.bib", "c.bib"))')
  assert.equal(bibliography('#show: tpl.with(bibliography: bibliography("r.bib"))')('ch/x.bib').text,
    '#show: tpl.with(bibliography: bibliography(("r.bib", "x.bib")))')
  assert.equal(bibliography('= No sources')('ch/x.bib').text, '= No sources\n#bibliography("x.bib")\n')
})

test('the same file under another spelling and commented calls are recognised', () => {
  assert.deepEqual(bibliography('#bibliography("../refs.bib")')('refs.bib'), { ok: true, text: '#bibliography("../refs.bib")' })
  assert.equal(bibliography('// #bibliography("old.bib")\n#bibliography("own.bib")')('ch/x.bib').text,
    '// #bibliography("old.bib")\n#bibliography(("own.bib", "x.bib"))')
})

test('calls this editor cannot extend stay untouched for the user', () => {
  for (const text of ['#bibliography("/refs" + ".bib")', '#bibliography(style: "apa", "a.bib")']) {
    assert.deepEqual(bibliography(text)('ch/x.bib'), { ok: false, text })
  }
  assert.deepEqual(bibliography('#bibliography("a.bib")', { staged: true, activeFile: 'ch/mod.typ' })('ch/x.bib'), { ok: false, text: '#bibliography("a.bib")' })
  assert.equal(bibliography('#bibliography("a.bib")', { staged: true })('ch/x.bib').text, '#bibliography(("a.bib", "x.bib"))') // a proposal edits through the editor
})
