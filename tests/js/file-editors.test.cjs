const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const root = path.resolve(__dirname, '../..')
const source = fs.readFileSync(path.join(root, 'web/js/features/file-editors.js'), 'utf8')
const context = vm.createContext({})
vm.runInContext(source.slice(source.indexOf('function parseBib'), source.indexOf('function replaceBib')), context)
const plain = value => JSON.parse(JSON.stringify(value))
const parse = text => plain(context.parseBib(text))

test('bibliography edits preserve other entries, unknown fields and nested values', () => {
  const text = '% Header\n@book{a, title = {Old {nested} title}, year = 2020, custom = {Keep me}}\n@article{b, title = "Untouched"}'
  const entries = parse(text)
  assert.equal(entries.length, 2)
  const field = entries[0].fields.find(f => f.name === 'title')
  assert.equal(field.value, 'Old {nested} title')
  const edited = text.slice(0, field.from) + '{New title}' + text.slice(field.to)
  assert.ok(edited.includes('custom = {Keep me}'))
  assert.ok(edited.endsWith('@article{b, title = "Untouched"}'))
  assert.equal(parse(edited)[0].fields.find(f => f.name === 'title').value, 'New title')
})

test('macro concatenation and special entries stay available in source mode', () => {
  const entries = parse('@string{publisher="Press"}\n@comment{Ignore @book{fake,}}\n@book{a, title={Part} # {Two}, publisher=publisher}')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].fields.find(f => f.name === 'title').simple, false)
  assert.equal(entries[0].fields.find(f => f.name === 'publisher').simple, false)
  assert.equal(context.bibSimpleValue('{Part {Nested}}'), true)
  assert.equal(context.bibSimpleValue('"Part" # "Two"'), false)
})

test('parenthesized bibliography records and incomplete input are handled safely', () => {
  const entries = parse('@book(a, title={Text (with parentheses)}, year=2026)\n@book{unfinished, title={')
  assert.equal(entries[0].fields[0].value, 'Text (with parentheses)')
  assert.equal(entries[0].invalid, undefined)
  assert.equal(entries[1].invalid, true)
})

test('bibliography type schemas cover Typst types, aliases and existing field aliases', () => {
  const types = vm.runInContext('BIB_ENTRY_TYPES', context)
  for (const type of ['article', 'book', 'inproceedings', 'online', 'thesis', 'report', 'patent', 'software', 'dataset', 'set', 'xdata', 'artwork', 'video']) {
    assert.ok(types.includes(type), type)
  }
  assert.equal(context.bibCanonicalType('conference'), 'inproceedings')
  assert.equal(context.bibCanonicalType('www'), 'online')
  assert.equal(context.bibCanonicalType('customtype'), 'misc')
  assert.deepEqual(plain(context.bibCoreFields(parse('@online{site, title={T}}')[0])), ['title', 'author', 'organization', 'year', 'url', 'urldate'])
  assert.deepEqual(plain(context.bibCoreFields(parse('@article{paper, journal={J}, date={2024}}')[0])).slice(0, 4), ['title', 'author', 'journal', 'date'])
  assert.ok(vm.runInContext('BIB_ALL_FIELDS', context).includes('eprinttype'))
})

test('CSV and TSV preserve quoted tabs, line breaks and empty fields', () => {
  const csv = fs.readFileSync(path.join(root, 'web/js/features/csv.js'), 'utf8')
  const ctx = vm.createContext({})
  vm.runInContext(csv.slice(0, csv.indexOf('const csvGrid')), ctx)
  const rows = [['Name', 'Value'], ['A\tB', 'line\nnext'], ['"quoted"', '']]
  for (const delimiter of [',', '\t']) {
    const encoded = ctx.writeCsv(rows, delimiter)
    assert.deepEqual(plain(ctx.parseCsv(encoded, delimiter)), rows)
  }
})

test('CSV cell review offsets include quoted multiline fields and CRLF correctly', () => {
  const csv = fs.readFileSync(path.join(root, 'web/js/features/csv.js'), 'utf8')
  const ctx = vm.createContext({})
  vm.runInContext(csv.slice(0, csv.indexOf('const csvGrid')), ctx)
  const text = 'a,"two,""quotes""\nand lines",\r\nb,c,d\r\n'
  const spans = plain(ctx.parseCsv(text, ',', true))
  assert.deepEqual(spans.map(row => row.map(r => text.slice(r.from, r.to))), [
    ['a', '"two,""quotes""\nand lines"', ''], ['b', 'c', 'd']
  ])
})

test('Bib field review patches only the selected field and preserves adjacent proposals', () => {
  const packages = fs.readFileSync(path.join(root, 'web/js/features/zz-change-packages.js'), 'utf8')
  vm.runInContext(packages.slice(packages.indexOf('function sessionBibField('), packages.indexOf('function sessionCard(')), context)
  const base = '@book{key, title={Old {nested} title}, author={Jane}, custom=macro}\n'
  const content = base.replace('Jane', 'Joan').replace('custom=macro', 'custom=macro, doi={new}')
  const file = { base, content }
  const apply = (text, patch) => text.slice(0, patch.from) + patch.insert + text.slice(patch.to)
  assert.equal(apply(base, context.sessionBibPatch(file, { entry: 0, name: 'author' }, true)), base.replace('Jane', 'Joan'))
  assert.equal(apply(content, context.sessionBibPatch(file, { entry: 0, name: 'author' }, false)), content.replace('Joan', 'Jane'))
  assert.equal(parse(apply(content, context.sessionBibPatch(file, { entry: 0, name: 'doi' }, false)))[0].fields.some(f => f.name === 'doi'), false)
  const added = parse(apply(base, context.sessionBibPatch(file, { entry: 0, name: 'doi' }, true)))[0]
  assert.equal(added.fields.find(f => f.name === 'doi').value, 'new')
  assert.equal(added.fields.find(f => f.name === 'author').value, 'Jane')
  assert.equal(added.fields.find(f => f.name === 'custom').value, 'macro')
})

test('Bib field review never guesses an entry by its shifted position', () => {
  const packages = fs.readFileSync(path.join(root, 'web/js/features/zz-change-packages.js'), 'utf8')
  vm.runInContext(packages.slice(packages.indexOf('function sessionBibField('), packages.indexOf('function sessionCard(')), context)
  const base = '@book{A, title={Title A}, author={Alice}}\n@book{B, title={Title B}, author={Bob}}'
  const content = '@book{C, title={Title B}, author={Bobby}}'
  const selector = { entry: 0, name: 'author' }
  assert.equal(context.sessionBibField({ base, content }, selector).ambiguous, true)
  assert.equal(context.sessionBibPatch({ base, content }, selector, true), null)
  assert.equal(context.sessionBibPatch({ base, content }, selector, false), null)
  const renamed = { base, content: base.replace('{B,', '{C,').replace('Bob', 'Bobby') }
  assert.equal(context.sessionBibPatch(renamed, { entry: 1, name: 'author' }, true), null)
  assert.equal(context.sessionBibPatch({ base: '@book{A, author={Alice}}', content }, selector, true), null)
  const added = { base, content: base + '\n' + content }
  const patch = context.sessionBibPatch(added, { entry: 2, name: 'author' }, true)
  const result = base.slice(0, patch.from) + patch.insert + base.slice(patch.to)
  assert.equal(parse(result)[0].fields.find(f => f.name === 'author').value, 'Alice')
  assert.equal(parse(result)[1].fields.find(f => f.name === 'author').value, 'Bob')
  assert.equal(parse(result)[2].fields.find(f => f.name === 'author').value, 'Bobby')
  const shifted = context.sessionBibField({ base, content: content.replace('{C,', '{B,') }, selector)
  assert.equal(shifted.old.key, 'B')
  assert.equal(shifted.before.value, 'Bob')
})

test('bundled data parsers reject invalid JSON, YAML and TOML', async () => {
  const { pathToFileURL } = require('node:url')
  const bundle = await import(pathToFileURL(path.join(root, 'vendor-cm.js')).href)
  assert.deepEqual(bundle.parseYaml('title: Test'), { title: 'Test' })
  assert.deepEqual(plain(bundle.parseToml('title = "Test"')), { title: 'Test' })
  assert.throws(() => bundle.parseYaml('value: [unterminated'))
  assert.throws(() => bundle.parseToml('title = '))
  assert.throws(() => JSON.parse('{broken'))
})


test('file type cancellation stays closed', async () => {
  const files = fs.readFileSync(path.join(root, 'web/js/80-files-images.js'), 'utf8')
  const funcs = files.slice(files.indexOf('async function chooseFileType'), files.indexOf('async function deleteFile'))
  const ctx = vm.createContext({ FILE_TYPES: ['typ', 'bib'], t: k => k, pickPop: async () => null, document: { activeElement: null } })
  vm.runInContext(funcs, ctx)
  for (const value of [-1, null, undefined, 99]) { ctx.pickPop = async () => value; assert.equal(await ctx.chooseFileType(), null) }
  ctx.pickPop = async () => 0
  assert.equal(await ctx.chooseFileType(), '.typ')
})

test('Typst text formatting cannot corrupt data or bibliography buffers', () => {
  const code = fs.readFileSync(path.join(root, 'web/js/98-format-toolbar.js'), 'utf8')
  let formatted = 0
  const ctx = vm.createContext({ tplName: 'data.csv', activeFile: '', tabName: () => 'main.typ', cm: { state: { facet: () => true }, focus: () => {} }, EditorView: { editable: {} }, fmtWrap: () => formatted++ })
  vm.runInContext(code.slice(code.indexOf('function fmtApply'), code.indexOf('document.querySelectorAll')), ctx)
  for (const name of ['data.csv', 'data.tsv', 'references.bib', 'data.json']) { ctx.tplName = name; ctx.fmtApply('bold') }
  assert.equal(formatted, 0)
  ctx.tplName = 'module.typ'; ctx.fmtApply('bold')
  assert.equal(formatted, 1)
})


test('empty cursor between its own markers toggles formatting off instead of growing markers', () => {
  const code = fs.readFileSync(path.join(root, 'web/js/98-format-toolbar.js'), 'utf8')
  const lib = code.slice(code.indexOf('function fmtWrap'), code.indexOf('document.querySelectorAll'))
  const ctx = vm.createContext({})
  ctx.cm = null
  vm.runInContext(lib + '\nthis.fmtWrap = fmtWrap;', ctx)
  const press = (text, from, to, a, b) => {
    let sel = { from, to }
    ctx.cm = {
      state: {
        doc: {
          get length() { return text.length },
          sliceString: (x, y) => text.slice(x, y),
        },
        get selection() { return { main: { ...sel } } },
        facet: () => true,
      },
      focus: () => {},
      dispatch(spec) {
        // CodeMirror-like: every change refers to the pre-dispatch document.
        const list = [].concat(spec.changes).map((c, i) => ({ from: c.from, to: c.to ?? c.from, insert: c.insert ?? '', i }))
        list.sort((x, y) => x.from - y.from || x.i - y.i)
        let out = '', pos = 0
        for (const c of list) {
          assert.ok(c.from >= pos, 'changes must be sorted and non-overlapping')
          out += text.slice(pos, c.from) + c.insert
          pos = c.to
        }
        text = out + text.slice(pos)
        if (spec.selection) sel = { from: spec.selection.anchor, to: spec.selection.head ?? spec.selection.anchor }
      },
    }
    ctx.fmtWrap(a, b)
    return { text, sel }
  }
  // Bold on empty doc, then toggle off from between the inserted markers.
  let r = press('', 0, 0, '*')
  assert.equal(r.text, '**')
  assert.deepEqual(r.sel, { from: 1, to: 1 })
  r = press(r.text, r.sel.from, r.sel.to, '*')
  assert.equal(r.text, '')
  assert.deepEqual(r.sel, { from: 0, to: 0 })
  // Asymmetric markers (underline) toggle off the same way.
  r = press('#underline[]', '#underline['.length, '#underline['.length, '#underline[', ']')
  assert.equal(r.text, '')
  assert.deepEqual(r.sel, { from: 0, to: 0 })
  // Range wrap/unwrap still works: selection stays on the text, behind the left marker.
  r = press('hello', 1, 4, '*')
  assert.equal(r.text, 'h*ell*o')
  assert.deepEqual(r.sel, { from: 2, to: 5 })
  r = press(r.text, r.sel.from, r.sel.to, '*')
  assert.equal(r.text, 'hello')
  assert.deepEqual(r.sel, { from: 1, to: 4 })
})
