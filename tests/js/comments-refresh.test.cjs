const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const source = fs.readFileSync('web/js/70-comments-popovers.js', 'utf8')
function setup() { // focus sits in the card (the clicked button), like right after resolve or delete
  const answers = []
  const c = vm.createContext({ mainThreads: null,
    docId: 'd', openN: 1, window: { changeSession: null }, threads: [], lastC: '', activeFile: 'x', shadow: '', getT: () => '', renders: 0, document: { activeElement: null },
    popAnchor: 1, paintBadge() {}, repaintCommentRanges() {}, proposalComments: live => live,
    api: () => new Promise(resolve => answers.push(resolve)),
    $: () => ({ querySelectorAll: () => [], contains: () => true }),
    renderPop() { c.renders++ },
  })
  vm.runInContext(source.slice(source.indexOf('function commentPackage'), source.indexOf('function paintBadge')), c)
  return { c, answers }
}
const flush = () => new Promise(r => setImmediate(r))

test('an own refresh repaints the card even when a live event already loaded the same comments', async () => {
  const { c, answers } = setup()
  const live = c.loadComments(), own = c.loadComments(true)
  answers[0]({ comments: [{ id: 'a', resolved: 1 }] }); await flush()
  answers[1]({ comments: [{ id: 'a', resolved: 1 }] }); await Promise.all([live, own])
  assert.equal(c.renders, 1)
})

test('an older answer arriving late never replaces newer comments', async () => {
  const { c, answers } = setup()
  const old = c.loadComments(), fresh = c.loadComments(true)
  answers[1]({ comments: [] }); await flush() // the comment is deleted
  answers[0]({ comments: [{ id: 'a' }] }); await Promise.all([old, fresh])
  assert.deepEqual(JSON.parse(JSON.stringify(c.threads)), [])
})
