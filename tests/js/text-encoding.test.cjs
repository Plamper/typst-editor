const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)])

test('frontend sources contain no double-encoded UTF-8', () => {
  const broken = /Â·|â€|â†/ // "·", "…", "–", "—", "→" read as Latin-1 and saved again
  const hits = files('web/js').filter(f => f.endsWith('.js') && broken.test(fs.readFileSync(f, 'utf8')))
  assert.deepEqual(hits, [])
})

test('diagnostic ranges with an en dash keep their end position', () => {
  const src = fs.readFileSync('web/js/50-preview.js', 'utf8')
  const ctx = vm.createContext({})
  vm.runInContext(src.slice(src.indexOf('// <diagRange>'), src.indexOf('// </diagRange>')), ctx)
  const text = 'first line\nsecond line\nthird'
  const starts = [0, 11, 23]
  const doc = { lines: 3, length: text.length, line: n => ({ from: starts[n - 1], to: n < 3 ? starts[n] - 1 : text.length }) }
  const r = ctx.diagRange({ range: '1:0–1:6' }, doc)
  assert.equal(text.slice(r.from, r.to), 'second')
})
