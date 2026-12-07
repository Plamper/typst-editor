// --- Typst preview: main file + uploads as shadow files in compiler ---
let renderN = 0, shownN = 0, pvMetaGen = 0, renderT = 0, oldPdf = null, pvTexts = [] // renderN: newest request, shownN: newest result on screen, pvMetaGen: render that owns the page state (text anchors below)
let pvLinks = [], pvOutline = [], pvOutlineGen = -1 // PDF layer: link boxes per page (viewport units) + outline with resolved pages + render generation it belongs to
let pvImgs = [], pvImgNeed = 0 // image boxes per page (operator list), only filled when the document actually draws images
let cmpWarns = [] // compiler warnings of the last good render (shown as yellow marks, never block)
let cmpWait = 0, lastInfra = false // compiler missing / last render infra error (watchdog heals)
const typstReady = () => !!window.$typst?.resetShadow // true once lazy bundle arrived (exports only; preview compiles in the worker below)
const PV_WORKER_URL = '/vendor/typst-all-in-one-0.8.0-rc3-89646b6f5523.js' // pinned, self-hosted (see vendor/); bundles Typst 0.15.1 (= CLI 0.15.1), RC chosen deliberately for compiler parity
const PV_WORKER_WASM = '/vendor/typst-compiler-0.8.0-rc3-85a071522388.wasm' // worker compiles only: no renderer WASM needed (pdf.js draws)
// measured 10.10.: no `new Worker` anywhere in web/ — compile + full raster ran on the main thread, typing stalled on big docs
const PV_WORKER_SRC = `
self.window = self // typst bundle touches bare window at import time (renderer heritage): alias it, compile never needs DOM
var T = null, M = null, baseFontBytes = [], loadedFontSig = '|'
function fix(v, n) {
  if (typeof v === 'bigint') return Number(v)
  if (!v || typeof v !== 'object' || n > 6) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    return null
  }
  var o, k, i
  if (Array.isArray(v)) {
    o = []
    for (i = 0; i < v.length; i++) o.push(fix(v[i], n + 1))
    return o
  }
  o = {}
  for (k in v) {
    try { o[k] = fix(v[k], n + 1) } catch (e) {}
  }
  return o
}
async function applyWorkerFonts(j) {
  if (!M || !T || j.fontSig === loadedFontSig) return
  var fb = await M.TypstSnippet.buildLocalFontResolver.call(T)
  var all = baseFontBytes.concat((j.serverFonts || []).concat(j.projectFonts || []).map(function (f) { return new Uint8Array(f.bytes) }))
  for (var i = 0; i < all.length; i++) {
    try { await fb.addFontData(all[i]) } catch (e) {}
  }
  var c = await T.getCompiler()
  await fb.build(function (resolver) { c.setFonts(resolver) })
  await c.reset()
  loadedFontSig = j.fontSig
}
var queued = [], initFailed = false
onmessage = function (e) {
  var j = e.data || {}
  if (j.cmd === 'init') {
    import(j.bundle).then(async function (m) {
      var api = m.$typst || m.default || m
      var raw = await Promise.all((j.fonts || []).map(function (u) {
        return fetch(u).then(function (r) { return r.ok ? r.arrayBuffer() : null }).then(function (b) { return b ? new Uint8Array(b) : null }).catch(function () { return null })
      }))
      baseFontBytes = raw.filter(Boolean)
      var fonts = (m.preloadRemoteFonts || m.loadFonts)(baseFontBytes, { assets: false })
      api.setCompilerInitOptions({ getModule: function () { return j.compiler }, beforeBuild: [fonts] })
      M = m
      T = api
      postMessage({ kind: 'ready' })
      queued.splice(0).forEach(function (q) { onmessage({ data: q }) }) // work that arrived while the compiler was loading
    }).catch(function (err) {
      initFailed = true
      postMessage({ kind: 'ready', fail: String((err && err.message) || err) })
      queued.splice(0).forEach(function (q) { postMessage({ kind: 'done', id: q.id, fail: 'init' }) })
    })
    return
  }
  if (j.cmd === 'work' && !T && !initFailed) { queued.push(j); return } // first render before the compiler is up: wait for it instead of failing
  if (j.cmd !== 'work' || !T) { // pre-init work: fail the job (bare return would stall the pvTail queue forever)
    if (j.cmd === 'work' && j.id != null) postMessage({ kind: 'done', id: j.id, fail: 'init' })
    return
  }
  ;(async function () {
    var diags = []
    var mapped = !j.full // incremental: the shadow files are still the ones the client sent last time
    var fontsApplied = false
    try {
      await applyWorkerFonts(j)
      fontsApplied = true
      if (j.full) { // files changed: full remap once, else only the document text below (reset would wipe the shadow)
        await T.resetShadow()
        var fs = j.files || []
        for (var k = 0; k < fs.length; k++) await T.mapShadow('/' + fs[k].name, new Uint8Array(fs[k].bytes))
        mapped = true // survived the full block: a content error below must not resend every image
      }
      await T.addSource(j.mainPath, j.main) // the document sits in its folder: "../img/a.png" reaches the project root
      var c = await T.getCompiler()
      if (j.full) await c.reset() // remapped shadow only: resetting every keystroke drops the incremental cache
      var r = await c.compile({ mainFilePath: j.mainPath, format: 1, diagnostics: 'full' })
      var pdf = r.result
      try { diags = fix(r.diagnostics || [], 0) } catch (e2) {}
      if (pdf && pdf.length) {
        postMessage({ kind: 'done', id: j.id, pdf: pdf, diags: diags, mapped: mapped, fontsApplied: fontsApplied }, [pdf.buffer])
      } else { // content error: resolved without bytes — diags carry the positions, message tops the empty state
        var firstMsg = ''
        try { firstMsg = String((diags[0] && diags[0].message) || '') } catch (e4) {}
        postMessage({ kind: 'done', id: j.id, fail: firstMsg || 'content', diags: diags, mapped: mapped, fontsApplied: fontsApplied })
      }
    } catch (err) {
      var fromTry = []
      try { fromTry = fix((err && err.diagnostics) || diags || [], 0) } catch (e3) {}
      postMessage({ kind: 'done', id: j.id, fail: String((err && err.message) || err), diags: fromTry, mapped: mapped, fontsApplied: fontsApplied })
    }
  })()
}
`
let pvWorker = null, pvWorkerOk = false, pvWorkerFail = false, pvJobN = 0 // compile worker: null until first render, Fail sticks (fallback takes over)
let pvMapped = false, pvSentSig = '', pvBibSig = '' // worker shadow state: remap only on change (same rule as main-thread shadowSig)
const FONT_EXT = /\.(ttf|otf|ttc|otc)$/i
const typstStr = s => '"' + s.replace(/[\\"]/g, '\\$&') + '"' // Typst string literal: font names may contain quotes or backslashes
const BUILTIN_FONTS = ['DejaVu Sans Mono', 'Libertinus Serif', 'New Computer Modern', 'New Computer Modern Math']
const SERVER_FONT_EAGER_FILES = 25, SERVER_FONT_EAGER_BYTES = 25 * 1024 * 1024
let serverFonts = [], serverFontFamilies = [] // catalog from GET /api/fonts
const serverFontBytes = new Map() // id -> Uint8Array
let projectFontByPath = new Map(), projectFontFamilies = [], pvFontMetaSig = ''
let typstMod = null, mainBaseFonts = null, mainFontSig = '|' // main-thread WASM font state (client PDF/SVG export + fallback)
function isValidFontBytes(b) {
  if (!b || b.length < 12) return false
  const tag = String.fromCharCode(b[0], b[1], b[2], b[3])
  return (b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) || tag === 'OTTO' || tag === 'ttcf' || tag === 'true' || tag === 'typ1'
}
function parseFontFamiliesJS(bytes) { // pure-JS SFNT/TTC name-table parser: project font families for autocomplete and insert
  if (!isValidFontBytes(bytes)) return []
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = o => dv.getUint16(o, false), u32 = o => dv.getUint32(o, false)
  const tagAt = o => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3])
  const decode = (off, len, pid, eid) => {
    if (off + len > bytes.length) return ''
    try {
      if (pid === 0 || (pid === 3 && (eid === 0 || eid === 1 || eid === 10))) {
        let s = ''
        for (let i = 0; i + 1 < len; i += 2) s += String.fromCharCode((bytes[off + i] << 8) | bytes[off + i + 1])
        return s.replace(/\0/g, '').trim()
      }
      if (pid === 1 && eid === 0) {
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[off + i])
        return s.replace(/\0/g, '').trim()
      }
    } catch (e) {}
    return ''
  }
  const prio = (pid, eid, lid) => (pid === 3 && (eid === 1 || eid === 10)) ? (lid === 0x0409 ? 0 : 2) : pid === 0 ? 1 : (pid === 1 && eid === 0) ? (lid === 0 ? 3 : 4) : (pid === 3 && eid === 0) ? 5 : 99
  const face = base => {
    if (base + 12 > bytes.length) return ''
    const nt = u16(base + 4)
    if (!nt || nt > 256 || base + 12 + nt * 16 > bytes.length) return ''
    let no = 0, nl = 0
    for (let i = 0; i < nt; i++) {
      const r = base + 12 + i * 16
      if (tagAt(r) === 'name') { no = u32(r + 8); nl = u32(r + 12); break }
    }
    if (!no || nl < 6 || no + nl > bytes.length) return ''
    const cnt = u16(no + 2), so = u16(no + 4)
    if (!cnt || 6 + cnt * 12 > nl || so > nl) return ''
    let b16 = null, b1 = null, decodes = 0
    for (let i = 0; i < cnt && decodes < 32; i++) { // decode only records that would win: hostile name tables stay cheap
      const r = no + 6 + i * 12, pid = u16(r), eid = u16(r + 2), lid = u16(r + 4), nid = u16(r + 6), ln = u16(r + 8), off = u16(r + 10)
      if ((nid !== 1 && nid !== 16) || !ln) continue
      const pr = prio(pid, eid, lid), best = nid === 16 ? b16 : b1
      if (pr >= 99 || (best && pr >= best[0])) continue
      decodes++
      const val = decode(no + so + off, ln, pid, eid); if (!val) continue
      if (nid === 16) { if (!b16 || pr < b16[0]) b16 = [pr, val] }
      else if (!b1 || pr < b1[0]) b1 = [pr, val]
    }
    return b16 ? b16[1] : (b1 ? b1[1] : '')
  }
  try {
    const out = [], seen = new Set()
    if (tagAt(0) === 'ttcf') {
      const n = Math.min(256, u32(8)), offs = new Set()
      for (let i = 0; i < n && 12 + (i + 1) * 4 <= bytes.length; i++) offs.add(u32(12 + i * 4))
      for (const o of offs) {
        const f = face(o)
        if (f && !seen.has(f.toLowerCase())) { seen.add(f.toLowerCase()); out.push(f) }
      }
    } else {
      const f = face(0)
      if (f) out.push(f)
    }
    return out
  } catch (e) { return [] }
}
function updateProjectFontMeta() {
  const sig = [...fileCache].filter(([n]) => FONT_EXT.test(n)).map(([n, c]) => pvFileSig(n, c)).join(',')
  if (sig === pvFontMetaSig) return
  pvFontMetaSig = sig
  projectFontByPath = new Map()
  const seen = new Map()
  for (const [n, c] of fileCache) {
    if (!FONT_EXT.test(n) || !c?.bytes) continue
    const fams = parseFontFamiliesJS(c.bytes)
    if (fams.length) projectFontByPath.set(n, fams)
    for (const f of fams) if (!seen.has(f.toLowerCase())) seen.set(f.toLowerCase(), f)
  }
  projectFontFamilies = [...seen.values()].sort((a, b) => a.localeCompare(b))
}
function availableFonts() { // unified deduplicated list for editor autocomplete (project > server > builtin)
  const map = new Map()
  const add = (family, source) => {
    const k = String(family || '').trim().toLowerCase()
    if (k && !map.has(k)) map.set(k, { family: String(family).trim(), source })
  }
  for (const f of projectFontFamilies) add(f, 'project')
  for (const f of serverFontFamilies) add(f, 'server')
  for (const f of BUILTIN_FONTS) add(f, 'builtin')
  return [...map.values()]
}
async function loadServerFonts() { // catalog on boot/login: powers autocomplete immediately without downloading binaries
  try {
    const r = await api('GET', '/api/fonts')
    serverFonts = Array.isArray(r?.fonts) ? r.fonts : []
    serverFontFamilies = Array.isArray(r?.families) ? r.families : []
    if (docId) queueRender()
  } catch (e) {} // offline/error: built-in + project fonts still work
}
function selectServerFontCatalog(main) {
  if (!serverFonts.length) return []
  const totalBytes = serverFonts.reduce((s, f) => s + (f.size || 0), 0)
  if (serverFonts.length <= SERVER_FONT_EAGER_FILES && totalBytes <= SERVER_FONT_EAGER_BYTES) return serverFonts
  const refs = new Set()
  const scan = txt => {
    for (const m of String(txt || '').matchAll(/"([^"\n]{1,120})"/g)) refs.add(m[1].trim().toLowerCase())
  }
  scan(main)
  const dec = new TextDecoder()
  for (const [n, c] of fileCache) {
    if (!/\.typ$/i.test(n) || !c?.bytes || c.bytes.length > 262144) continue
    try { scan(dec.decode(c.bytes)) } catch (e) {}
  }
  return serverFonts.filter(f => Array.isArray(f.families) && f.families.some(fam => refs.has(fam.toLowerCase())))
}
async function collectRenderFonts(main) { // active server fonts (fetched + cached) + valid project fonts + stable fontSig
  const picked = selectServerFontCatalog(main)
  await Promise.all(picked.map(async f => {
    if (serverFontBytes.has(f.id)) return
    try {
      const r = await fetch(f.url)
      if (!r.ok) return
      const b = new Uint8Array(await r.arrayBuffer())
      if (isValidFontBytes(b)) serverFontBytes.set(f.id, b)
    } catch (e) {}
  }))
  const sFonts = picked.filter(f => serverFontBytes.has(f.id)).sort((a, b) => a.id.localeCompare(b.id))
    .map(f => ({ id: f.id, bytes: serverFontBytes.get(f.id) }))
  const pFonts = [...fileCache].filter(([n, c]) => FONT_EXT.test(n) && isValidFontBytes(c?.bytes))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, c]) => ({ name, sig: pvFileSig(name, c), bytes: c.bytes }))
  const fontSig = sFonts.map(f => f.id).join(',') + '|' + pFonts.map(f => f.sig).join(',')
  return { serverFonts: sFonts, projectFonts: pFonts, fontSig }
}
let pvTextDone = [] // per-page text index state: raster fills it early, pvTextAll fills the rest
const PV_HASH_MAX = 262144 // hash files up to 256KB: live same-length edits change the sig, big binaries use mtime+length only
function pvHash(b) { // FNV-1a over bytes: cheap change detector for text files (no crypto needed)
  let h = 2166136261
  for (let i = 0; i < b.length; i++) { h ^= b[i]; h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(36)
}
const pvFileSig = (n, c) => n + ':' + c.version + ':' + c.bytes.length + (c.bytes.length <= PV_HASH_MAX ? ':' + pvHash(c.bytes) : '')
const pvJobs = new Map() // worker round-trips by job id
const PV_RASTER_MAX_PX = 12e6, PV_RESCALE_MS = 100 // 12 MP backing cap per page + zoom/DPR re-raster debounce
let pvScale = 2, pvPageSize = null, pvSlots = [], pvObs = null, pvRescaleT = 0 // virtual list: one slot per page, only visible ones rasterized
function pvRasterScale(w, h) {
  const target = (pvZoom / 100) * (window.devicePixelRatio || 1)
  return Math.min(Math.max(2, target), Math.sqrt(PV_RASTER_MAX_PX / Math.max(1, w * h)))
}
let pvZoomMode = 'page' // pct | width | page (persisted below; page is the calm default for a fresh browser)
let typstPm = null // compiler loads async: UI stays clickable while WASM loads
let typstWarned = false // max 1 warning: no endless retry on blocked CDN
const typstFonts = [ // self-hosted default text set (see vendor/manifest.json): replaces the bundle's remote default
  '/vendor/font-DejaVuSansMono-Bold-bce60f1b4421.ttf', '/vendor/font-DejaVuSansMono-BoldOblique-91713a71d550.ttf',
  '/vendor/font-DejaVuSansMono-Oblique-742097840c54.ttf', '/vendor/font-DejaVuSansMono-b4a6c3e4faab.ttf',
  '/vendor/font-LibertinusSerif-Bold-0264914210ed.otf', '/vendor/font-LibertinusSerif-BoldItalic-47a665259f09.otf',
  '/vendor/font-LibertinusSerif-Italic-9a393d63d6e0.otf', '/vendor/font-LibertinusSerif-Regular-fcf06307a773.otf',
  '/vendor/font-LibertinusSerif-Semibold-a4b3f28e8588.otf', '/vendor/font-LibertinusSerif-SemiboldItalic-397f0d7aba35.otf',
  '/vendor/font-NewCM10-Bold-947931c42ca3.otf', '/vendor/font-NewCM10-BoldItalic-0ddd9bab5b7d.otf',
  '/vendor/font-NewCM10-Italic-70c9c811bb0e.otf', '/vendor/font-NewCM10-Regular-2f751e3082ce.otf',
  '/vendor/font-NewCMMath-Bold-8956f7ef6c21.otf', '/vendor/font-NewCMMath-Book-b2e655d5cae5.otf',
  '/vendor/font-NewCMMath-Regular-bfd2f9b22caa.otf']
function ensureTypst() {
  if (typstPm) return typstPm
  typstPm = import(PV_WORKER_URL).then(async m => { // pinned, self-hosted (see vendor/); bundles Typst 0.15.1 (= CLI 0.15.1), RC chosen deliberately for compiler parity
    const raw = await Promise.all(typstFonts.map(u => fetch(u).then(r => r.ok ? r.arrayBuffer() : null).then(b => b ? new Uint8Array(b) : null).catch(() => null)))
    mainBaseFonts = raw.filter(Boolean)
    typstMod = m
    if (!window.$typst) window.$typst = m.$typst || m.default || m // ESM bundle sets no global: adopt it
    // bundle default points to missing WASM (404): pin explicitly (see docs example)
    const fontLoader = (m.preloadRemoteFonts || m.loadFonts)(mainBaseFonts, { assets: false }) // local fonts, no remote fetch
    window.$typst.setCompilerInitOptions({ getModule: () => '/vendor/typst-compiler-0.8.0-rc3-85a071522388.wasm', beforeBuild: [fontLoader] })
    window.$typst.setRendererInitOptions({ getModule: () => '/vendor/typst-renderer-0.8.0-rc3-b6947e0293db.wasm', beforeBuild: [fontLoader] })
  }).catch(e => {
    typstPm = null // allow retry: watchdog retries instead of stalling
    if (!typstWarned) { typstWarned = true; console.warn('Compiler still loading - network/adblock issue.', e) }
    throw new Error(t('downloads.compilerLoading'))
  })
  return typstPm
}
async function syncMainFonts(main) { // keep main-thread $typst (client PDF/SVG export + fallback) in parity with worker fonts
  if (!typstMod || !window.$typst) return
  const rf = await collectRenderFonts(main)
  if (rf.fontSig === mainFontSig) return
  const fb = await typstMod.TypstSnippet.buildLocalFontResolver.call(window.$typst)
  for (const b of [...(mainBaseFonts || []), ...rf.serverFonts.map(f => f.bytes), ...rf.projectFonts.map(f => f.bytes)]) {
    try { await fb.addFontData(b) } catch (e) {}
  }
  const c = await window.$typst.getCompiler()
  await fb.build(resolver => c.setFonts(resolver))
  await c.reset()
  mainFontSig = rf.fontSig
}
setTimeout(() => {
  if (!typstReady() || !window.pdfjsLib) $('cdnLine').style.display = 'block'
  else $('cdnLine').style.display = 'none'
}, 5000)
function updExports() {
  const r = typstReady() || pvWorkerOk, tip = r ? '' : t('preview.stillLoading')
  for (const id of ['dlPdf', 'dlSvg']) { const b = $(id); if (!b) continue; b.disabled = !r; b.title = r ? b.getAttribute('aria-label') : tip }
}
const updExportsT = setInterval(() => { updExports(); if (typstReady() || pvWorkerOk) clearInterval(updExportsT) }, 2000)
function pvEnsureWorker() { // compile worker (Blob URL: no shell/backend change needed, CSP allows worker-src blob:)
  if (pvWorker || pvWorkerFail) return pvWorker
  let w = null
  try {
    w = new Worker(URL.createObjectURL(new Blob([PV_WORKER_SRC], { type: 'text/javascript' })), { type: 'module' })
  } catch (e) { pvWorkerFail = true; return null } // no Worker (exotic browser): main-thread fallback below
  pvWorker = w
  w.onmessage = e => {
    const m = e.data || {}
    if (m.kind === 'ready') {
      if (m.fail) { // bundle/WASM blocked (adblock): give up on the worker, fallback compiles on the main thread
        pvWorkerFail = true
        try { w.terminate() } catch (_) {}
        pvWorker = null; pvMapped = false
        for (const [, j] of pvJobs) j.bad(Object.assign(new Error(m.fail), { diags: m.diags }))
        pvJobs.clear()
      } else { pvWorkerOk = true; $('cdnLine').style.display = 'none'; updExports(); if (docId) render() }
      if (m.fail && docId) render() // worker dead on arrival: fall back without waiting for the watchdog
      return
    }
    if (m.kind !== 'done') return
    const j = pvJobs.get(m.id)
    if (!j) return
    pvJobs.delete(m.id)
    if (m.fail) j.bad(Object.assign(new Error(m.fail), { diags: m.diags, mapped: !!m.mapped, fontsApplied: !!m.fontsApplied }))
    else j.ok(m)
  }
  w.onerror = () => { // worker died: pending jobs fail into the error path; the first crashes get a fresh worker, repeated ones fall back to the main thread
    pvEnsureWorker.crashes = (pvEnsureWorker.crashes || 0) + 1
    if (pvEnsureWorker.crashes >= 3) pvWorkerFail = true
    try { w.terminate() } catch (_) {}
    pvWorker = null; pvWorkerOk = false; pvMapped = false; pvSentFontSig = '|'
    for (const [, j] of pvJobs) j.bad(new Error(t('preview.compileFailed')))
    pvJobs.clear()
    if (docId) render()
  }
  try { w.postMessage({ cmd: 'init', bundle: location.origin + PV_WORKER_URL, compiler: location.origin + PV_WORKER_WASM, fonts: typstFonts.map(f => location.origin + f) }) } // blob workers resolve no relative/absolute paths: fully qualified or it 404s in the worker
  catch (e) { pvWorkerFail = true; try { w.terminate() } catch (_) {} pvWorker = null; return null }
  return pvWorker
}
let pvTail = Promise.resolve() // compile queue: one worker round-trip at a time (parallel resetShadow/compile races corrupt the shadow)
let pvSentFontSig = '|' // font signature last applied inside the worker (rebuilt only on change)
function pvCall(job, id) { // one compile round-trip (rejects into the render error path, keeps last good preview)
  return new Promise((ok, bad) => {
    pvTail = pvTail.then(() => new Promise(done => {
      if (id !== renderN) { done(); ok({ skip: true }); return } // stale: newer render queued, spare the worker
      const w = pvEnsureWorker()
      if (!w || pvWorkerFail || !pvWorkerOk) { done(); bad(new Error(t('preview.compileFailed'))); return }
      const message = { ...job, full: job.sig !== pvSentSig || !pvMapped }
      if (!message.full) delete message.files
      if (job.fontSig === pvSentFontSig) { delete message.serverFonts; delete message.projectFonts }
      let hang = 0 // a compile that never answers (wasm trap, hung package fetch) must not block every later render
      pvJobs.set(job.id, {
        ok: m => { clearTimeout(hang); pvSentSig = job.sig; pvMapped = true; if (m.fontsApplied && job.fontSig != null) pvSentFontSig = job.fontSig; done(); ok(m) },
        bad: e => { // worker mapped the files before the content error: no full resend next keystroke
          clearTimeout(hang)
          if (e && e.mapped) { pvSentSig = job.sig; pvMapped = true } else pvMapped = false
          if (e && e.fontsApplied && job.fontSig != null) pvSentFontSig = job.fontSig
          done(); bad(e)
        }
      })
      hang = setTimeout(() => {
        if (!pvJobs.has(job.id)) return
        pvJobs.delete(job.id)
        try { w.terminate() } catch (_) {} // fresh worker on the next render, the cached mapping died with this one
        if (pvWorker === w) { pvWorker = null; pvWorkerOk = false }
        pvMapped = false; pvSentFontSig = '|'
        done(); bad(new Error(t('preview.compileFailed')))
        if (docId) setTimeout(() => render(), 0)
      }, 90000)
      try { w.postMessage(message) } catch (e) { clearTimeout(hang); pvJobs.delete(job.id); pvMapped = false; done(); bad(e) }
    }))
  })
}
let typstT0 = 0 // load start: hint only on real stall, not on slow net
function noteCompiler(preview) { // hint instead of endless rendering note (only on stall)
  if (!typstT0) typstT0 = Date.now()
  $('cdnLine').style.display = 'block'
  if (++cmpWait >= 8 && Date.now() - typstT0 > 25000 && !preview.querySelector('.pvPage[data-done], canvas')) {
    preview.innerHTML = '<p class="empty">' + t('preview.needsInternet') + ' <button>' + t('preview.tryAgain') + '</button></p>'
    preview.querySelector('button').onclick = () => render()
  }
}
setInterval(() => { // watchdog: dead render (init race, dropped retry) heals itself
  if (docId && !tplName && lastInfra && !$('preview').querySelector('.pvPage[data-done], canvas')) render()
}, 3000)
const fileCache = new Map() // project path -> {version, bytes}: reload only on change
function queueRender() { clearTimeout(renderT); window.__pvQueued = true; renderT = setTimeout(render, RENDER_MS) } // compile debounce
window.__pvIdle = () => !window.__pvQueued && !window.__pvRenders // test hook: no compile queued or running, so pages, text index and links stay put
async function pvFiles() { // stale list after a co-editor deleted a file: refresh once, then compile without it
  try { return await pvFilesOnce() } catch (e) {
    if (!e || e.status !== 404) throw e
    filesDirty = true
    if (e.fileName) { lastFiles = lastFiles.filter(f => f.path !== e.fileName); fileCache.delete(e.fileName) } // the dead file stays out even when the list refresh fails (429/offline): no endless 404 loop
    return pvFilesOnce()
  }
}
async function loadProjectFiles(force) { // the project file list (compile root of the open document); false = superseded
  if (!docId || !docProject) return true
  if (!force && !filesDirty && Date.now() - filesAt < FILES_TTL) return true // list only when changed/stale, not per keystroke
  const id = docId, epoch = openN, n = ++filesLoadN
  let r
  try { r = await api('GET', `/api/projects/${docProject}/files`) }
  catch (e) { console.warn('file list stale, using cache', e); return id === docId && epoch === openN } // 429/offline: reuse lastFiles, no wipe
  if (id !== docId || epoch !== openN || n !== filesLoadN) return false
  lastFiles = r.files; docResReadonly = r.readonly !== false
  filesDirty = false; filesAt = Date.now()
  const sig = docResReadonly + '|' + lastFiles.map(f => f.path + ':' + f.version).join('|')
  if (sig !== lastMedia) { lastMedia = sig; renderMediaChips(lastFiles); tabSig = ''; queueTabs(); globalThis.zoteroFollowTab?.() } // manager chips and tabs only on change
  return true
}
let filesLoadN = 0
async function pvFilesOnce() { // file list + bytes + bib keys (no compiler mapping: worker preview and main-thread export share it)
  const myDoc = docId, epoch = openN
  if (!myDoc) return null
  if (!await loadProjectFiles() || myDoc !== docId || epoch !== openN) return null
  const files = lastFiles, project = docProject
  const seen = new Set()
  await Promise.all(files.map(async f => { // parallel: no serial fetch for many files
    seen.add(f.path)
    const c = fileCache.get(f.path)
    if (!(c && f.path === activeFile && (tabDirty || liveTab(f.path))) && (!c || c.version !== f.version)) { // an unsaved draft is cached by its live text: no refetch per keystroke
      let rr
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          rr = await fetch(fileUrl(f.path, project))
          if (rr.ok || rr.status < 500 || attempt) break
        } catch (e) { if (attempt) throw e }
        await new Promise(resolve => setTimeout(resolve, 500)) // one retry for network/server failures, never loop on denied/missing files
        if (myDoc !== docId || epoch !== openN) return
      }
      if (myDoc !== docId || epoch !== openN) return // next doc: drop, never fill its cache (nor evict from its list)
      if (!rr.ok) {
        const message = t('preview.fileLoadFailed', { name: f.path, status: rr.status })
        throw Object.assign(new Error(message), { status: rr.status, fileName: f.path, diags: [{ severity: 'error', message }] }) // never compile with a missing or outdated input
      }
      const bytes = new Uint8Array(await rr.arrayBuffer())
      if (myDoc !== docId || epoch !== openN) return
      const now = fileCache.get(f.path)
      if (now && now !== c || f.path === activeFile && (tabDirty || (c && liveTab(f.path)))) return // server bytes must not replace the live draft, nor bytes written while this fetch ran
      fileCache.set(f.path, { version: f.version, bytes })
      // All current inputs must survive until compilation; prune removed files below.
    }
  }))
  if (myDoc !== docId || epoch !== openN) return null // switched or reopened mid-fetch: the cache may be half filled, never compile it
  for (const k of [...fileCache.keys()]) if (!seen.has(k)) fileCache.delete(k)
  const sig = myDoc + '\u0002' + docMain() + '\u0002' + [...fileCache].map(([n, c]) => pvFileSig(n, c)).join('|')
  if (sig !== pvBibSig) { // files changed: recollect #cite sources once
    pvBibSig = sig
    bibKeys = []
    const bibSeen = new Set()
    const collect = txt => {
      try {
        for (const m of String(txt).matchAll(/@\w+\s*\{\s*([^,\s}]+)/g))
          if (!bibSeen.has(m[1])) { bibSeen.add(m[1]); bibKeys.push(m[1]) }
      } catch (e) {}
    }
    const dec = new TextDecoder()
    for (const [n, c] of fileCache) {
      if (!/\.bib$/i.test(n)) continue
      try { collect(dec.decode(c.bytes)) } catch (e) {}
    }
  }
  updateProjectFontMeta()
  return { sig, doc: myDoc }
}
async function shadowAll(main) { // project files as shadow, the document at docMain(): main-thread fallback and PDF/SVG export share it
  const id = docId, epoch = openN
  const pf = await pvFiles()
  const current = () => id === docId && epoch === openN
  if (!pf || !current()) return false
  await syncMainFonts(main)
  if (!current()) return false
  if (pf.sig !== shadowSig) { // files changed: full remap once, else only the document text below
    shadowSig = '' // half-mapped on throw: force remap next time
    await $typst.resetShadow()
    const comp = await $typst.getCompiler()
    await comp.reset() // remapped shadow only: resetting every keystroke drops the incremental cache
    if (!current()) return false
    for (const [n, c] of fileCache) { await $typst.mapShadow('/' + n, c.bytes); if (!current()) return false }
    shadowSig = pf.sig
  }
  await $typst.addSource(docMain(), main)
  return current()
}
const pvStale = (id, myDoc, myTplName) => id < shownN || myDoc !== docId || myTplName !== tplName // a newer result is on screen: drop older work
const pvDecoded = new WeakMap() // bytes -> decoded text
function pvSrcList() { // live source texts for honest cross-file anchors: [{key, text}]
  const out = []
  try {
    out.push({ key: '', text: activeFile ? shadow : getT() })
    const dec = new TextDecoder()
    for (const [n, c] of fileCache) {
      if (!/\.(typ|bib|csv)$/i.test(n) || n === activeFile) continue
      if (!c || !c.bytes || c.bytes.length > 262144) continue
      try {
        let text = pvDecoded.get(c.bytes) // decoded once per cached file: sync asks for every source several times per cursor move
        if (text == null) { text = dec.decode(c.bytes); pvDecoded.set(c.bytes, text) }
        out.push({ key: n, text })
      } catch (e) {}
    }
    if (activeFile && !out.some(s => s.key === activeFile)) out.push({ key: activeFile, text: getT() })
  } catch (e) {}
  return out
}
function pvMetaClaim(id) { // the shared page state can only be taken by a result at least as new as the last one
  if (id < pvMetaGen) return false
  pvMetaGen = id
  return true
}
async function render() {
  window.__pvQueued = false; window.__pvRenders = (window.__pvRenders || 0) + 1
  try { return await renderNow() } finally { window.__pvRenders-- }
}
async function renderNow() {
  const id = ++renderN, preview = $('preview'), myDoc = docId, myTplName = tplName, myEpoch = openN
  if (!myDoc || myTplName) return
  pvBar() // zoom pill extras once (needs consts from later files)
  if (pvWorkerFail || !pvEnsureWorker()) { await renderDirect(id, preview); return } // no worker: main-thread compile
  if (!window.pdfjsLib) { $('cdnLine').style.display = 'block'; lastInfra = true; setTimeout(() => { if (docId) render() }, 3000); return } // lib blocked: retry later
  if (!pvWorkerOk) { noteCompiler(preview); lastInfra = true; return } // worker boots: ready-handler re-renders
  cmpWait = 0; typstT0 = 0; $('cdnLine').style.display = 'none'
  let wDiags = null, doc = null // worker diags of this render: empty-pdf failures tag along (compile resolves, pdf.js throws)
  try {
    const main = window.changeSession ? sessionMainText() : activeFile ? shadow : getT() // file tab: preview still compiles the document text
    const settled = synced || openedTrashed // before the first live sync the buffer is empty: its one blank page must not use up the saved scroll spot
    const pf = await pvFiles()
    if (!pf) { if (myEpoch === openN && myDoc === docId) queueRender(); return } // a resource poll superseded the list load: retry, no other render would
    if (pvStale(id, myDoc, myTplName)) return // stale: skip wasted compile
    const rf = await collectRenderFonts(main)
    if (pvStale(id, myDoc, myTplName)) return
    const job = { cmd: 'work', id: ++pvJobN, main, mainPath: docMain(), sig: pf.sig,
      files: [...fileCache].map(([n, c]) => ({ name: n, bytes: c.bytes })),
      fontSig: rf.fontSig, serverFonts: rf.serverFonts, projectFonts: rf.projectFonts }
    const m = await pvCall(job, id) // compile off the main thread: typing stays fluid
    if (!m || m.skip || pvStale(id, myDoc, myTplName)) return
    wDiags = m.diags
    if (pvStale(id, myDoc, myTplName)) return
    doc = await pdfjsLib.getDocument({ data: m.pdf }).promise
    if (pvStale(id, myDoc, myTplName)) { try { doc.destroy() } catch (e) {} return }
    const n = doc.numPages
    if (!pvMetaClaim(id)) { try { doc.destroy() } catch (e) {} return } // a newer result already owns the page state
    pvScale = 2 // anchor coordinate scale; canvas backing follows zoom * dpr in pvDraw
    const sizes = []
    for (let p = 1; p <= n; p++) { // sizes only (no raster): slots keep total height, no scroll jump
      const pg = await doc.getPage(p)
      sizes.push(pg.getViewport({ scale: 1 }))
      if (pvStale(id, myDoc, myTplName) || id !== pvMetaGen) { try { doc.destroy() } catch (e) {} return }
    }
    if (pvStale(id, myDoc, myTplName) || id !== pvMetaGen) { try { doc.destroy() } catch (e) {} return }
    pvPageSize = sizes[0]
    pvModeApply() // width/page zoom follows current layout
    pvTexts = Array.from({ length: n }, () => []) // dense: sync math indexes by page (holes would crash it)
    pvTextDone = Array.from({ length: n }, () => false)
    pvLinks = Array.from({ length: n }, () => [])
    pvImgs = Array.from({ length: n }, () => [])
    pvImgNeed = pvHasImages() ? 1 : 0 // no image() in any reachable source: skip operator lists entirely
    pvSlots = sizes.map((v, k) => {
      const s = document.createElement('div')
      s.className = 'pvPage'; s.dataset.page = k + 1; s.dataset.r = v.height / v.width; s.dataset.w = v.width
      s.style.width = pvCssW(v.width) + 'px'; s.style.height = pvCssW(v.height) + 'px'
      const c = document.createElement('canvas')
      c.width = 16; c.height = 16 // blank until rasterized: slot keeps layout, backing stays tiny
      pvBlank(c)
      s.appendChild(c)
      return s
    })
    const a0 = pvAnchorRead(preview) // rough anchor: which pages will be in view after the swap
    const first = a0.page >= 0 ? a0.page : 0, hv = Math.max(1, Math.ceil(preview.clientHeight / Math.max(1, (pvSlots[0] ? parseFloat(pvSlots[0].style.height) : 600))) + 1)
    for (let k = first; k < Math.min(pvSlots.length, first + hv + 1); k++) { // no blank flash: visible pages are ready before the old ones go
      try { await pvDraw(pvSlots[k], doc, id, true) } catch (e) {}
      if (pvStale(id, myDoc, myTplName) || id !== pvMetaGen) { try { doc.destroy() } catch (e) {} return }
    }
    if (pvStale(id, myDoc, myTplName) || id !== pvMetaGen) { try { doc.destroy() } catch (e) {} return } // template/closed view or newer page state: never swap a stale render in
    const anchor = pvAnchorRead(preview) // at swap time: the awaits above take seconds, an early anchor goes stale
    shownN = id // a compiled result newer than the screen wins, even when another render is still queued
    preview.replaceChildren(...pvSlots)
    try { oldPdf?.destroy() } catch (e) {} // only the document that was really on screen may be released here
    oldPdf = doc
    pvAnchorBack(preview, anchor)
    if (settled) scrollApplyPreview() // first render of a reopened doc: back to its saved page + offset
    pvWatch(doc, id, myDoc, myTplName) // visible pages (+ buffer) rasterize, far ones evict
    pvTextAll(doc, id, myDoc, myTplName) // text index for every page: sync works past the visible window
    pvLoadOutline(doc, id).catch(() => {}) // badges keep the last outline until the new one is ready
    clearErr() // running again: clear marks
    cmpWarns = (wDiags || []).filter(d => d && d.severity === 'warning'); if (cmpWarns.length) paintErr()
    lastInfra = false
  } catch (e) {
    if (doc && doc !== oldPdf) { try { doc.destroy() } catch (e2) {} } // failed before the swap: never leave an unshown document alive
    if (!pvStale(id, myDoc, myTplName) && id >= pvMetaGen) { // error: keep last render, red lines, never wrong empty text
      cmpDiags = ((e && e.diags) || wDiags || []).filter(d => d && d.severity === 'error'); paintErr() // worker diags only: main-thread shadows are stale here (errDiags stays in renderDirect)
      const firstMsg = (errLines[0] && errLines[0].msg || '').split('\n')[0].slice(0, 200)
      const lined = errLines.some(e => e.line)
      if (!$('preview').querySelector('.pvPage[data-done]')) {
        const p = el('p', 'empty') // real message, not generic: package errors live in other files
        p.append(document.createTextNode(firstMsg ? t('preview.couldNotRender', { msg: firstMsg }) : t('preview.couldNotRenderBare')))
        const btn = el('button', null, t('preview.tryAgain')); btn.onclick = () => render(); p.appendChild(btn)
        if (pvObs) pvObs.disconnect()
        pvSlots = []; pvPageSize = null
        $('preview').replaceChildren(p)
        if (firstMsg) { if (navigator.onLine !== false) toast(t('preview.typstError', { msg: firstMsg.slice(0, 140) })) } // offline: inline message suffices, no toast spam (worker path)
        else if (navigator.onLine !== false) toast(t('preview.loadFailed'), () => render())
      } else if (errLines.length && !lined && errKey !== lastErrToast && navigator.onLine !== false) { lastErrToast = errKey; toast(t('preview.typstError', { msg: firstMsg.slice(0, 140) })) } // line errors: red marks + badge suffice, no toast per keystroke
      lastInfra = !errLines.length && !$('preview').querySelector('.pvPage[data-done]') // infra (not content): watchdog retries
    }
  }
}
function pvCssW(w) { return w * pvZoom / 100 } // css px at current zoom (backing/pvScale = true size)
function pvBlank(c) { c.style.width = '100%'; c.style.height = '100%' } // unrasterized: fill the slot (white page look)
function pvFitCanvas(c) { // CSS size from zoom, scale-aware (sizeCanvas in 90-settings assumes scale 2)
  const s = +c.dataset.s || pvScale
  c.style.width = (c.width / s * pvZoom / 100) + 'px'
  c.style.maxWidth = 'none' // none: zoom may exceed container, preview scrolls
  c.style.height = 'auto'
}
async function pvDraw(slot, doc, id, detached, rescale) { // rasterize one slot (backing freed again when far outside); detached: slot not in the DOM yet (pre-draw before the swap)
  if ((!detached && !slot.isConnected) || (!rescale && slot.dataset.done) || slot.dataset.busy || id !== pvMetaGen) return // newer page state: this slot will never be shown
  const c0 = slot.firstChild, sw = +slot.dataset.w || 0
  if (rescale && slot.dataset.done && c0 && sw && Math.abs((+c0.dataset.s || 0) - pvRasterScale(sw, sw * (+slot.dataset.r || 1.414))) < 0.05) return
  slot.dataset.busy = '1'
  try {
    const p = +slot.dataset.page
    const page = await doc.getPage(p)
    if (id < shownN || id !== pvMetaGen || (!detached && !slot.isConnected)) return
    const base = page.getViewport({ scale: 1 })
    const rs = pvRasterScale(base.width, base.height)
    const c = slot.firstChild
    if (rescale && slot.dataset.done && c && Math.abs((+c.dataset.s || 0) - rs) < 0.05) return
    const rv = page.getViewport({ scale: rs })
    const out = rescale ? document.createElement('canvas') : c
    out.width = Math.ceil(rv.width); out.height = Math.ceil(rv.height) // backing = viewport at zoom * dpr
    out.dataset.s = rs
    out.setAttribute('role', 'img'); out.setAttribute('aria-label', t('preview.pageLabel', { n: p }))
    await page.render({ canvasContext: out.getContext('2d'), viewport: rv }).promise
    if (id < shownN || id !== pvMetaGen || (!detached && !slot.isConnected)) return
    pvFitCanvas(out) // CSS size only, not canvas.width
    if (rescale && c && c.parentNode === slot) slot.replaceChild(out, c) // swap only once painted: no white flash on zoom
    if (!pvTextDone[p - 1]) {
      const v = page.getViewport({ scale: pvScale })
      const tc = await page.getTextContent() // click anchors: each visible word knows its spot
      if (id < shownN || id !== pvMetaGen) return
      const boxes = pvBoxes(tc, v, page), links = await pvPageLinks(doc, page, v)
      const imgs = pvImgNeed ? await pvPageImgs(page, v) : []
      if (id < shownN || id !== pvMetaGen) return
      pvTexts[p - 1] = boxes // both anchors land after the last await: a newer render starts empty
      pvLinks[p - 1] = links
      pvImgs[p - 1] = imgs
      pvPaintLinks(slot, p - 1)
      try { pvTextDone[p - 1] = true } catch (e) {}
    }
    slot.dataset.done = '1'
    delete slot.dataset.retry
  } catch (e) {
    if (!rescale && !detached && id >= shownN && id === pvMetaGen && slot.isConnected) { // a dropped raster would leave this page blank until the next render
      const a = +(slot.dataset.retry || 0)
      if (a < 2) { slot.dataset.retry = String(a + 1); setTimeout(() => pvDraw(slot, doc, id).catch(() => {}), 400 * (a + 1)) }
    }
    if (!rescale) throw e // callers like the PNG export still see the failure
  } finally {
    delete slot.dataset.busy
    if (slot.isConnected) pvSweep() // a draw that finished after its page left the buffer still frees its backing
  }
}
function pvEvict(slot) { // free backing of far pages (slot keeps layout, text anchors stay for sync)
  if (!slot.dataset.done || slot.dataset.busy) return
  delete slot.dataset.done
  const c = slot.firstChild
  if (c) { c.width = 16; c.height = 16; pvBlank(c) }
}
function pvSweep() {
  if (window.Present?.isOn()) return // evict rasterized slots far outside the viewport
  if (!pvSlots.length) return
  const pv = $('preview'), pr = pv.getBoundingClientRect(), pad = 2 * pr.height
  for (const s of pvSlots) {
    if (!s.dataset.done || s.dataset.busy) continue
    const r = s.getBoundingClientRect()
    if (r.bottom < pr.top - pad || r.top > pr.bottom + pad) pvEvict(s)
  }
}
function pvWatch(doc, id, myDoc, myTplName) { // draw on scroll into view (+2 viewports buffer), sweep the rest
  if (pvObs) pvObs.disconnect()
  pvObs = new IntersectionObserver(es => {
    if (id < shownN || id !== pvMetaGen || (myDoc !== undefined && (myDoc !== docId || myTplName !== tplName))) return
    for (const en of es) if (en.isIntersecting) pvDraw(en.target, doc, id, false, !!en.target.dataset.done)
    pvSweep()
  }, { root: $('preview'), rootMargin: '200% 0' + 'px' }) // string split: one literal with space+letters trips check_i18n
  for (const s of pvSlots) pvObs.observe(s)
}
function pvBoxes(tc, v, page) { // textContent -> click anchors in viewport px (raster-independent)
  const tr = v.transform, a = tr[0], b = tr[1], cc = tr[2], d = tr[3], ee = tr[4], ff = tr[5]
  const ax = Math.abs(a) || 1, ay = Math.abs(d) || 1
  return tc.items.map(it => {
    const m = it.transform || [], rot = Math.abs(m[1] || 0) >= 0.01 || Math.abs(m[2] || 0) >= 0.01 // rotated: its own baseline angle keeps it clickable
    const w = (it.width || 0) * ax, h = (it.height || 0) * ay
    const x = a * it.transform[4] + cc * it.transform[5] + ee, y = b * it.transform[4] + d * it.transform[5] + ff
    const ang = rot ? Math.atan2(b * (m[0] || 0) + d * (m[1] || 0), a * (m[0] || 0) + cc * (m[1] || 0)) : 0
    return { s: it.str, x: x + w / 2, x0: x, w, h: h || 10, y: y - (h || 10) / 2, y0: y, ang, vw: v.width, vh: v.height, rot, fam: page ? pvFontName(page, it.fontName) : '' }
  })
}
function pvFontsMissing(tc, page) { // an undrawn page whose fonts are unknown yet (fonts are shared: usually only the first page with a new font pays)
  const seen = new Set()
  for (const it of tc.items || []) {
    const fn = it.fontName
    if (!fn || seen.has(fn) || !String(it.str || '').trim()) continue
    seen.add(fn)
    try { page.commonObjs.get(fn) } catch (e) { return true }
  }
  return false
}
function pvFontName(page, fn) { // embedded base font name: the only honest way to tell math from body text (NewCMMath, STIXTwoMath, …)
  if (!fn) return ''
  try { const f = page.commonObjs.get(fn); return String((f && f.name) || '') } catch (e) { return '' }
}
function pvMat(m1, m2) { // PDF matrix concat, same order as the renderer: m1 then m2
  return [
    m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
  ]
}
function pvImgSig(page, id) { // decoded pixels sampled into a short identity: a logo repeats, two photos at the same spot do not
  if (!id) return ''
  let o = typeof id === 'object' ? id : null // inline images come as the decoded object itself, no store entry
  if (!o) for (const store of [page.objs, page.commonObjs]) {
    try { o = store && store.get(String(id)); if (o) break } catch (e) {} // large images live in commonObjs, not page.objs
  }
  if (!o) return '' // image object not resolved: geometry stays the only hint
  const d = o.data
  const head = (o.width || 0) + 'x' + (o.height || 0)
  if (!d || !d.length) return head
  let h = 2166136261
  const step = Math.max(1, Math.floor(d.length / 512)) // bounded work for full-page raster images
  for (let i = 0; i < d.length; i += step) h = Math.imul(h ^ d[i], 16777619)
  return head + ':' + d.length + ':' + (h >>> 0).toString(36)
}
async function pvPageImgs(page, v) { // image boxes from the content stream: images have no text and no annotation to guess from
  const OPS = window.pdfjsLib && pdfjsLib.OPS
  if (!OPS) return []
  let list
  try { list = await page.getOperatorList() } catch (e) { return [] } // broken content stream: no anchors, never throw into the render
  const out = [], stack = []
  let ctm = [1, 0, 0, 1, 0, 0]
  const box = m => { // unit square under the current matrix -> viewport box (rotation and scale included)
    const q = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, w]) => {
      const x = m[0] * u + m[2] * w + m[4], y = m[1] * u + m[3] * w + m[5]
      return [v.transform[0] * x + v.transform[2] * y + v.transform[4], v.transform[1] * x + v.transform[3] * y + v.transform[5]]
    })
    const xs = q.map(p => p[0]), ys = q.map(p => p[1])
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
  }
  const add = (id, m) => {
    const b = box(m)
    if (b.x1 - b.x0 < 2 || b.y1 - b.y0 < 2) return // hairline/background fill: no honest hit area
    out.push({ ...b, w: b.x1 - b.x0, h: b.y1 - b.y0, id: typeof id === 'object' ? 'inline' : String(id || ''), sig: pvImgSig(page, id), vw: v.width, vh: v.height })
  }
  for (let i = 0; i < list.fnArray.length; i++) {
    const op = list.fnArray[i], a = list.argsArray[i]
    if (op === OPS.save) stack.push(ctm)
    else if (op === OPS.restore) { if (stack.length) ctm = stack.pop() }
    else if (op === OPS.transform) { if (Array.isArray(a) && a.length >= 6) ctm = pvMat(ctm, a) }
    else if (op === OPS.paintFormXObjectBegin) { stack.push(ctm); if (a && Array.isArray(a[0]) && a[0].length >= 6) ctm = pvMat(ctm, a[0]) }
    else if (op === OPS.paintFormXObjectEnd) { if (stack.length) ctm = stack.pop() }
    else if (op === OPS.paintImageXObject || op === OPS.paintJpegXObject || op === OPS.paintInlineImageXObject || op === OPS.paintImageMaskXObject) add(a && a[0], ctm)
  }
  return out
}
function pvHasImages() { // cheap source scan: operator lists cost real time on long documents without any image
  try { return pvSrcList().some(s => s.text && /(?:^|[^\w.])image(?:\.decode)?\s*\(/.test(s.text)) } catch (e) { return true }
}
function pvImgBoxes() { // stable images in reading order: a logo repeated at the same spot on many pages is decoration
  const out = []
  for (let pi = 0; pi < pvImgs.length; pi++) for (const b of pvImgs[pi] || []) {
    if (!b.id || pvImgRepeat(pi, b)) continue
    out.push({ ...b, page: pi })
  }
  out.sort((a, b) => a.page - b.page || a.y0 - b.y0 || a.x0 - b.x0)
  return out
}
function pvImgRepeat(pi, b) { // same size and spot on another page: header/footer decoration (ids differ per page)
  for (let k = 0; k < pvImgs.length; k++) {
    if (k === pi) continue
    const hit = (pvImgs[k] || []).some(o => (!b.sig || !o.sig || b.sig === o.sig) // content equal; no fingerprint: geometry only
      && Math.abs(o.x0 - b.x0) <= 2 && Math.abs(o.y0 - b.y0) <= 2 && Math.abs(o.w - b.w) <= 2 && Math.abs(o.h - b.h) <= 2)
    if (hit) return true
  }
  return false
}
const PV_LINK_SCHEME = /^(https?|mailto):/i // only schemes a browser tab may open safely from a PDF
async function pvDestTarget(doc, dest) { // PDF destination (name or explicit array) -> page + top; null: unresolvable
  for (let a = 0; a < 3; a++) { // a transient pdf.js failure must not drop a heading badge for good
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest
      if (!Array.isArray(d) || !d[0]) return null
      const page = await doc.getPageIndex(d[0]) // 0-based
      const kind = String((typeof d[1] === 'string' ? d[1] : d[1] && d[1].name) || '')
      const top = kind === 'XYZ' ? d[3] : (kind === 'FitH' || kind === 'FitBH' ? d[2] : (kind === 'FitR' ? d[5] : null))
      const left = kind === 'XYZ' || kind === 'FitR' ? d[2] : null // column of the target: a two-column page has the same height twice
      return { page, top: typeof top === 'number' && isFinite(top) ? top : null, left: typeof left === 'number' && isFinite(left) ? left : null }
    } catch (e) {
      if (a === 2) return null // broken destination: no jump, never throw into the render
      await sleep(200 * (a + 1))
    }
  }
  return null
}
async function pvPageLinks(doc, page, v) { // annotation layer: external URLs and internal jumps as boxes
  let anns = []
  try { anns = await page.getAnnotations() } catch (e) { return [] }
  const out = []
  for (const a of anns) {
    if (!a || a.subtype !== 'Link' || !a.rect) continue
    const r = v.convertToViewportRectangle(a.rect)
    const box = { x0: Math.min(r[0], r[2]), y0: Math.min(r[1], r[3]), x1: Math.max(r[0], r[2]), y1: Math.max(r[1], r[3]), vw: v.width, vh: v.height }
    if (box.x1 - box.x0 < 1 || box.y1 - box.y0 < 1) continue // invisible/degenerate: never a click target
    const url = a.url || a.unsafeUrl || ''
    if (url && PV_LINK_SCHEME.test(url)) { out.push({ ...box, url }); continue }
    if (a.dest) {
      const dest = await pvDestTarget(doc, a.dest)
      if (dest) out.push({ ...box, dest })
    }
  }
  return out
}
function pvPaintLinks(slot, pi) { // percent boxes: zoom and relayout need no update, browser does hit testing
  if (!slot) return
  const old = slot.querySelector('.pvLinks')
  if (old) old.remove()
  const links = pvLinks[pi] || []
  if (!links.length) return
  const box = document.createElement('div')
  box.className = 'pvLinks'
  links.forEach((L, i) => {
    const a = document.createElement('a')
    a.style.left = (L.x0 / L.vw * 100) + '%'
    a.style.top = (L.y0 / L.vh * 100) + '%'
    a.style.width = ((L.x1 - L.x0) / L.vw * 100) + '%'
    a.style.height = ((L.y1 - L.y0) / L.vh * 100) + '%'
    if (L.url) { a.href = L.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = L.url }
    else { // internal destination: scrolls the preview, and click sync takes the source along
      a.href = '#'; a.title = t('preview.linkPage', { n: L.dest.page + 1 })
      a.dataset.pvLink = String(i)
    }
    a.setAttribute('aria-label', a.title)
    box.appendChild(a)
  })
  slot.appendChild(box)
}
const scrollAnims = new WeakMap() // one animation per element: a jump and a follow never fight
const selfTops = new WeakMap() // last scrollTop this app wrote per element (editor and preview)
let pvSelfTop = -1 // last preview scrollTop this app wrote: a user scroll differs and moves the editor
function pvSelfWrite(el) {
  if (!el) return
  selfTops.set(el, el.scrollTop)
  if (el.id === 'preview') pvSelfTop = el.scrollTop
}
function smoothWrote(el) { // a scroll event caused by our own glide/follow, not by the reader
  const t = selfTops.get(el)
  return t != null && Math.abs((el.scrollTop || 0) - t) < 2
}
function smoothStop(el) {
  const a = scrollAnims.get(el)
  if (a) { cancelAnimationFrame(a.raf); scrollAnims.delete(el) }
}
function smoothScroll(el, y) { // jump: quintic in-out, one fixed duration so editor and preview arrive together
  const max = Math.max(0, el.scrollHeight - el.clientHeight)
  const target = Math.max(0, Math.min(max, y))
  const running = scrollAnims.get(el)
  if (running && running.jump && Math.abs(running.target - target) < 1) return // already flying there
  smoothStop(el)
  let calm = false
  try { calm = matchMedia('(prefers-reduced-motion: reduce)').matches } catch (e) {}
  const from = el.scrollTop, dy = target - from
  if (calm || Math.abs(dy) < 1) { el.scrollTop = target; pvSelfWrite(el); return }
  pvSelfWrite(el) // mark the start: a scroll event still in flight from before must not stop this animation
  const dur = 320, t0 = performance.now(), a = { jump: true, target, raf: 0 }
  const step = now => {
    if (!smoothWrote(el)) { scrollAnims.delete(el); return } // someone else moved it (reader, scrollbar, CM): their position wins
    const k = Math.min(1, (now - t0) / dur)
    el.scrollTop = from + dy * k * k * k * (k * (6 * k - 15) + 10) // smootherstep: no overshoot, no hard start
    pvSelfWrite(el)
    if (k < 1) a.raf = requestAnimationFrame(step)
    else scrollAnims.delete(el)
  }
  scrollAnims.set(el, a)
  a.raf = requestAnimationFrame(step)
}
function smoothFollow(el, y) { // cursor/scroll follow: new targets keep position and speed, so nothing restarts
  const max = Math.max(0, el.scrollHeight - el.clientHeight)
  const target = Math.max(0, Math.min(max, y))
  let calm = false
  try { calm = matchMedia('(prefers-reduced-motion: reduce)').matches } catch (e) {}
  if (calm) { smoothStop(el); el.scrollTop = target; pvSelfWrite(el); return }
  let a = scrollAnims.get(el)
  if (a && a.follow) { a.target = target; return }
  smoothStop(el)
  if (Math.abs(target - el.scrollTop) < 1) { el.scrollTop = target; pvSelfWrite(el); return }
  pvSelfWrite(el) // mark the start: a scroll event still in flight from before must not stop this follow
  a = { follow: true, target, v: 0, t: performance.now(), omega: 28, raf: 0 }
  const step = now => {
    if (!smoothWrote(el)) { scrollAnims.delete(el); return } // someone else moved it (reader, scrollbar, CM): their position wins
    const dt = Math.max(0.001, Math.min(0.05, (now - a.t) / 1000))
    a.t = now
    const x = el.scrollTop, c = x - a.target, e = Math.exp(-a.omega * dt)
    const nx = a.target + (c + (a.v + a.omega * c) * dt) * e
    a.v = (a.v - (a.v + a.omega * c) * a.omega * dt) * e
    el.scrollTop = nx
    pvSelfWrite(el)
    if (Math.abs(nx - a.target) < 0.5 && Math.abs(a.v) < 4) {
      el.scrollTop = a.target
      pvSelfWrite(el)
      scrollAnims.delete(el)
      return
    }
    a.raf = requestAnimationFrame(step)
  }
  scrollAnims.set(el, a)
  a.raf = requestAnimationFrame(step)
}
function pvScrollStop() { try { smoothStop($('preview')) } catch (e) {} } // any deliberate scroll wins over a jump still in flight
function pvScrollTo(pv, y) { smoothScroll(pv, y) }
const pvBox0 = $('preview') // guarded: unit tests slice this file with a bare $ stub
if (pvBox0 && pvBox0.addEventListener) pvBox0.addEventListener('wheel', pvScrollStop, { passive: true }) // user scroll wins over a jump animation
function pvGotoTarget(target) { // internal jump: destination page, refined by its top coordinate
  if (!target) return
  const pv = $('preview'), s = pvSlots[target.page]
  if (s) {
    const pr = pv.getBoundingClientRect(), sr = s.getBoundingClientRect()
    const hPt = +s.dataset.w * +s.dataset.r, cssH = parseFloat(s.style.height) || 0
    let y = 0
    if (target.top != null && hPt > 0 && cssH > 0) y = Math.max(0, Math.min(cssH, cssH * (1 - target.top / hPt))) // dest.top and hPt are both PDF points (slots come from a scale-1 viewport)
    pvScrollTo(pv, pv.scrollTop + sr.top - pr.top + y - pv.clientHeight * 0.12)
    return
  }
  const cv = pvCanvasList()[target.page] // fallback path: bare canvases, page top only
  if (!cv) return
  const pr = pv.getBoundingClientRect(), cr = cv.getBoundingClientRect()
  pvScrollTo(pv, pv.scrollTop + cr.top - pr.top - pv.clientHeight * 0.12)
}
async function pvLoadOutline(doc, id) { // bookmarks with pages: the honest anchor chain for source -> PDF
  let root = []
  const gone = () => id < shownN || (id !== pvMetaGen && id !== shownN) // a newer render that claimed the page state but never reached the screen must not cancel the outline of the one that is shown
  try { root = await doc.getOutline() || [] } catch (e) { return }
  if (gone()) return // page state was replaced while the outline loaded
  const out = []
  const walk = async (list, depth) => {
    for (const it of list || []) {
      if (gone()) return
      let target = it && it.dest ? await pvDestTarget(doc, it.dest) : null
      if (!target && it && it.dest) { // the page tree of a fresh document may not resolve a destination yet: one retry keeps the heading's badge
        await new Promise(r => setTimeout(r, 120))
        if (gone()) return
        target = await pvDestTarget(doc, it.dest)
      }
      if (target) out.push({ title: String((it && it.title) || ''), page: target.page, depth })
      if (it && it.items && it.items.length) await walk(it.items, depth + 1)
    }
  }
  await walk(root, 0)
  if (gone()) return
  pvOutline = out
  pvOutlineGen = id // sync only trusts the outline of the render that is on screen
  try { paintOutline() } catch (e) {} // sidebar badges follow the PDF, not the cursor
}
function srcMask(t) { // document with raw blocks, URLs and comments blanked (newlines kept): structure regexes only see real markup
  const s = String(t), n = s.length, out = [], urlRe = /https?:\/\/[^\s`<]*/y // one pass, left to right: whatever opens first wins (a "/*" inside `raw` or a URL is no comment)
  const blank = (a, b) => s.slice(a, b).replace(/[^\n]/g, ' ')
  let from = 0, i = 0
  const cut = (a, b, text) => { out.push(s.slice(from, a), text); from = i = b }
  while (i < n) {
    const c = s.charCodeAt(i)
    if (c === 96) { // `
      let r = 1
      while (s.charCodeAt(i + r) === 96) r++
      if (r >= 3) { const e = s.indexOf('`'.repeat(r), i + r), end = e < 0 ? n : e + r; cut(i, end, blank(i, end)); continue }
      if (r === 2) { cut(i, i + 2, '  '); continue }
      const nl = s.indexOf('\n', i), lim = nl < 0 ? n : nl, e = s.indexOf('`', i + 1)
      if (e > 0 && e < lim) { cut(i, e + 1, blank(i, e + 1)); continue }
      i += r; continue
    }
    if (c === 104) { // h: a lowercase http(s) URL is one literal token, no markup or comment starts inside
      urlRe.lastIndex = i
      const m = urlRe.exec(s)
      if (m) { cut(i, i + m[0].length, ' '.repeat(m[0].length)); continue }
    } else if (c === 47) { // /
      const d = s.charCodeAt(i + 1)
      if (d === 42) { const e = s.indexOf('*/', i + 2), end = e < 0 ? n : e + 2; cut(i, end, blank(i, end)); continue }
      if (d === 47) { const e = s.indexOf('\n', i), end = e < 0 ? n : e; cut(i, end, ' '.repeat(end - i)); continue } // only lowercase http(s) is a URL, every other // is a comment
    }
    i++
  }
  out.push(s.slice(from))
  return out.join('')
}
function srcHeadings(t) { // source headings outside raw blocks/comments (line, level, raw title)
  const lines = String(t).split('\n'), mask = srcMask(t).split('\n'), out = []
  for (let i = 0; i < lines.length && i < mask.length; i++) {
    const m = mask[i].match(/^(=+)\s+/)
    if (!m) { // #heading(level: 2)[Title] is a heading too: it has a bookmark, a page and a place in the section chain
      const fm = mask[i].match(/^\s*#heading\s*(?:\(([^()]*)\))?\s*\[/)
      const body = fm && lines[i].match(/^\s*#heading\s*(?:\([^()]*\))?\s*\[(.*)\]\s*(?:\/\/.*)?$/)
      if (body && body[1].trim()) out.push({ line: i + 1, level: Math.max(1, +((fm[1] || '').match(/level\s*:\s*(\d+)/) || [0, 1])[1]), title: body[1].trim() })
      continue
    }
    const L = lines[i], pre = (L.match(/^=+\s+/) || m)[0].length, urls = [...L.matchAll(/https?:\/\/[^\s`<]*/g)].map(u => [u.index, u.index + u[0].length]) // raw prefix: the mask turns a leading `raw` title into blanks the prefix would swallow
    let end = L.length // a trailing "// TODO" is a comment, not part of the title (URLs keep their slashes)
    for (let k = pre; k < L.length - 1; k++) {
      if (L[k] === '/' && L[k + 1] === '/' && mask[i][k] === ' ' && !urls.some(([a, b]) => k >= a && k < b)) { end = k; break }
    }
    out.push({ line: i + 1, level: m[1].length, title: L.slice(pre, end).trimEnd() })
  }
  return out
}
function pvOlNorm(s) { return syncPlain(String(s)).replace(/^\d+(?:\s+\d+)*\s+/, '') } // heading text: no labels/markup, no "1.2 "
function pvOlBare(s) { return pvOlNorm(s).replace(/^(?:\d+(?:\s+\d+)*|[a-z]|[ivxlcdm]+)\s+/, '') } // also letters/roman: template numbering
function pvOlMatch(text, from, anyGen) { // PDF bookmark index for a source heading, in document order; -1: not in the outline
  if (!pvOutline.length || (!anyGen && pvOutlineGen !== shownN)) return -1
  const want = pvOlNorm(text)
  if (!want) return -1
  for (let k = from; k < pvOutline.length; k++) if (pvOlNorm(pvOutline[k].title) === want) return k
  const bare = pvOlBare(text)
  for (let k = from; k < pvOutline.length; k++) if (bare && pvOlBare(pvOutline[k].title) === bare) return k
  return -1
}
let pvSecMemo = null // { doc, outline, gen, out }
function pvSections() { // source heading line -> PDF page, in document order (the anchor chain)
  if (pvOutlineGen !== shownN) return [] // outline of an older render: no pages it could honestly give
  const doc = typeof cm !== 'undefined' && cm && cm.state ? cm.state.doc : null // the same text, outline and render: the cursor and image/formula lookups ask many times per move
  if (doc && pvSecMemo && pvSecMemo.doc === doc && pvSecMemo.outline === pvOutline && pvSecMemo.gen === pvOutlineGen) return pvSecMemo.out
  const out = []
  let at = 0
  for (const h of srcHeadings(getT())) {
    const k = pvOlMatch(h.title, at)
    if (k < 0) continue
    at = k + 1
    out.push({ line: h.line, page: pvOutline[k].page, title: h.title })
  }
  if (doc) pvSecMemo = { doc, outline: pvOutline, gen: pvOutlineGen, out }
  return out
}
function pvSecAtLine(line) { // source line -> its section with inclusive page and line bounds
  const secs = pvSections()
  let i = -1
  for (let k = 0; k < secs.length && secs[k].line <= line; k++) i = k
  if (i < 0) return null
  const sec = secs[i], next = secs[i + 1] || null
  return { ...sec, endPage: next ? next.page : Math.max(0, pvTexts.length - 1), endLine: next ? next.line - 1 : Infinity }
}
function pvSecAtY(pi, y) { // preview point -> section: several headings share a page, so their height decides
  const secs = pvSections(), lines = getT().split('\n')
  let sec = null, next = null
  for (const s of secs) {
    if (s.page > pi) { next = s; break }
    if (s.page < pi) { sec = s; continue }
    const hit = syncAnchor(lines, s.line)
    if (!hit || hit.it.y <= y) sec = s
    else { next = s; break }
  }
  return { sec, next }
}
function pvPageMeta(doc, p, scale) { // one page: text anchors + link boxes + image boxes (indexed past the visible window)
  return doc.getPage(p).then(async page => {
    const v = page.getViewport({ scale })
    const tc = await page.getTextContent()
    const imgs = pvImgNeed ? await pvPageImgs(page, v) : [] // operator list first: it also resolves the page fonts
    if (!pvImgNeed && pvFontsMissing(tc, page)) { try { await page.getOperatorList() } catch (e) {} } // text content alone never loads a font: math detection needs its embedded name
    return { items: pvBoxes(tc, v, page), links: await pvPageLinks(doc, page, v), imgs }
  })
}
if (pvBox0 && pvBox0.addEventListener) pvBox0.addEventListener('click', e => { // internal PDF destination: external links open natively
  const a = e.target.closest ? e.target.closest('.pvLinks a[data-pv-link]') : null
  if (!a) return
  e.preventDefault() // hash href: never let a stale link layer touch the URL and the app scroll
  const slot = a.closest('.pvPage'), pi = slot ? +slot.dataset.page - 1 : -1
  const L = pi >= 0 ? (pvLinks[pi] || [])[+a.dataset.pvLink] : null
  if (!L || !L.dest) return
  pvGotoTarget(L.dest)
  pvSyncDest(L.dest).finally(pvClicked) // follow mode: the editor moves to the same destination
})
function pvClicked() { window.__pvClicks = (window.__pvClicks || 0) + 1 } // test hook: a preview click or link jump finished moving the cursor
async function pvTextAll(doc, id, myDoc, myTplName) { // every page gets anchors + links: sync works past the visible window
  try {
    for (let p = 1; p <= pvTexts.length; p++) {
      if (pvStale(id, myDoc, myTplName) || id !== pvMetaGen) return
      if (pvTextDone[p - 1]) continue
      let meta
      try { meta = await pvPageMeta(doc, p, pvScale) } catch (e) { // one bad page must not stay unindexed for good
        await sleep(300)
        try { meta = await pvPageMeta(doc, p, pvScale) } catch (e2) { continue }
      }
      if (pvStale(id, myDoc, myTplName) || id !== pvMetaGen) return
      pvTexts[p - 1] = meta.items
      pvLinks[p - 1] = meta.links
      pvImgs[p - 1] = meta.imgs
      pvPaintLinks(pvSlots[p - 1], p - 1)
      try { pvTextDone[p - 1] = true } catch (e) {}
      if (p % 8 === 0) await new Promise(r => setTimeout(r, 0)) // yield: typing stays fluid on long docs
    }
  } catch (e) {}
  if (syncMiss) queueSyncPv() // a sync that ran before the new page text was indexed: retry once it is
  if (syncEdMiss) { syncEdMiss = false; queueSyncEd() } // one retry now that the text index is complete
}
function pvAnchorRead(pv) { // first visible slot + offset (scrollTop alone drifts when heights change)
  const pr = pv.getBoundingClientRect(), top = pv.scrollTop
  const slots = pv.querySelectorAll('.pvPage')
  for (let k = 0; k < slots.length; k++) {
    const r = slots[k].getBoundingClientRect()
    if (r.bottom > pr.top + 1) return { top, page: k, off: r.top - pr.top }
  }
  return { top, page: -1, off: 0 } // no slots (first render, error text): keep scrollTop below
}
function pvAnchorBack(pv, a) {
  const slots = pv.querySelectorAll('.pvPage')
  if (a && a.page >= 0 && slots.length && a.page < slots.length) {
    const r = slots[a.page].getBoundingClientRect(), pr = pv.getBoundingClientRect()
    pv.scrollTop += (r.top - pr.top) - a.off
  } else if (a) pv.scrollTop = Math.min(a.top, Math.max(0, pv.scrollHeight - pv.clientHeight))
  pvSelfWrite(pv)
}
// --- Per-document scroll memory: editor + preview spot, this browser/device only ---
const SCROLL_KEY = 'typst_scroll' // localStorage stays on this device: another machine keeps its own spots
const SCROLL_MAX = 200 // bounded store: oldest documents fall out instead of growing forever
function scrollMap() { // read at every use: another tab may have saved a different document since load
  try {
    const s = JSON.parse(localStorage.getItem(SCROLL_KEY) || '{}')
    if (s && typeof s === 'object' && !Array.isArray(s)) return s
  } catch (e) {}
  return {}
}
let scrollRestore = null // loaded on open; editor and preview apply it once their content is ready
let scrollT = 0
const scrollNum = v => Number.isFinite(+v) ? +v : 0
function scrollRead(id) { // snapshot: a later save must not change the values this open restores
  const s = scrollMap()[id]
  if (!s || typeof s !== 'object') return null
  return { doc: id, epoch: 0, l: Math.max(1, scrollNum(s.l) || 1), lo: Math.max(0, scrollNum(s.lo)), p: s.p == null ? -1 : scrollNum(s.p), po: scrollNum(s.po), pt: Math.max(0, scrollNum(s.pt)), ed: false, pv: false }
}
function saveDocScroll() { // scroll, doc switch and pagehide write the latest spot: it survives reloads
  if (!docId || tplName || openedTrashed || !synced || window.suggestionDraft || window.changeSession) return // loading/trash/review: never overwrite a good spot with another buffer
  const pending = scrollRestore && scrollRestore.doc === docId ? scrollRestore : null
  const all = scrollMap() // merge with what another tab may have written: only this document changes below
  const prev = all[docId] && typeof all[docId] === 'object' ? all[docId] : {}
  const e = Object.assign({}, prev)
  if (!activeFile && cm.scrollDOM.clientHeight && (!pending || pending.edApplied)) { // file tab, hidden editor, or restore not yet painted: keep the saved spot
    const ed = cm.scrollDOM, block = cm.lineBlockAtHeight(ed.scrollTop)
    e.l = cm.state.doc.lineAt(block.from).number
    e.lo = Math.max(0, Math.round(ed.scrollTop - block.top))
  }
  const pv = $('preview')
  if (pv.clientHeight && pv.querySelector('.pvPage') && (!pending || pending.pv)) { // hidden/empty/error preview or restore pending: keep the last good preview spot
    const a = pvAnchorRead(pv)
    e.p = a.page; e.po = Math.round(a.off); e.pt = Math.round(a.top)
  }
  e.t = Date.now()
  all[docId] = e
  const keys = Object.keys(all)
  if (keys.length > SCROLL_MAX) keys.sort((a, b) => scrollNum(all[a].t) - scrollNum(all[b].t)).slice(0, keys.length - SCROLL_MAX).forEach(k => delete all[k])
  try { localStorage.setItem(SCROLL_KEY, JSON.stringify(all)) } catch (e) {} // quiet: a lost scroll spot must never evict draft stashes
}
function queueDocScroll() {
  clearTimeout(scrollT)
  scrollT = setTimeout(saveDocScroll, 300) // one write after a scroll gesture, not per pixel
}
function scrollApplyEditor() { // after Yjs sync: line + offset survive edits above the saved spot
  const r = scrollRestore
  if (!r || r.doc !== docId || r.epoch !== openN || r.ed || activeFile || window.suggestionDraft || window.changeSession || (!synced && !openedTrashed)) return
  if (!cm.scrollDOM.clientHeight) return // read-only view: setView retries once the editor is visible
  r.ed = true
  const line = Math.max(1, Math.min(cm.state.doc.lines, r.l))
  const top = Math.max(0, cm.lineBlockAt(cm.state.doc.line(line).from).top + r.lo)
  requestAnimationFrame(() => {
    if (r.epoch !== openN || r.doc !== docId) return
    cm.scrollDOM.scrollTop = Math.min(top, Math.max(0, cm.scrollDOM.scrollHeight - cm.scrollDOM.clientHeight))
    pvSelfWrite(cm.scrollDOM) // restore, not a reader scroll: the saved preview spot must win
    r.edApplied = true
  })
}
function scrollApplyPreview() { // page + offset survive new page sizes and zoom changes
  const r = scrollRestore
  if (!r || r.doc !== docId || r.epoch !== openN || r.pv || window.suggestionDraft || window.changeSession) return
  const pv = $('preview')
  if (!pv.clientHeight) return // editor-only view: setView retries once the preview is visible
  const pages = pv.querySelectorAll('.pvPage').length ? pv.querySelectorAll('.pvPage') : pv.querySelectorAll('canvas')
  if (r.p >= 0) {
    if (!pages.length) return // first render still pending: keep the saved page for the next call
    const node = pages[Math.min(r.p, pages.length - 1)], nr = node.getBoundingClientRect(), pr = pv.getBoundingClientRect()
    pv.scrollTop += (nr.top - pr.top) - r.po
  } else if (r.pt) {
    if (pv.scrollHeight <= pv.clientHeight) return
    pv.scrollTop = Math.min(r.pt, pv.scrollHeight - pv.clientHeight)
  }
  pvSelfWrite(pv)
  r.pv = true
}

async function renderDirect(id, preview) { // fallback: no worker (exotic browser, blocked bundle) — same output, main thread
  let cmp = null, settled = false // single compile: error path reuses its diagnostics (no second compile)
  const myDoc = docId, myTplName = tplName
  if (!myDoc || myTplName) return
  if (!typstReady()) { noteCompiler(preview); lastInfra = true; ensureTypst().then(() => { if (docId) render() }).catch(() => {}); return } // loads in background, renders after
  if (!window.pdfjsLib) { $('cdnLine').style.display = 'block'; lastInfra = true; setTimeout(() => { if (docId) render() }, 3000); return } // lib blocked: retry later
  if (pvObs) pvObs.disconnect() // only now: an early return above keeps the visible pages, their observer and their slots
  pvSlots = []; pvPageSize = null // bare canvases below: drop slot state (zoom clicks size them directly)
  cmpWait = 0; typstT0 = 0; $('cdnLine').style.display = 'none'
  let doc = null
  try {
    const prev = renderDirect.tail || Promise.resolve() // the shared main-thread compiler: one run at a time, each reads its main text inside the turn (an older run must not write its text after a newer one)
    let release = () => {}
    renderDirect.tail = new Promise(r => { release = r })
    await prev
    try {
      settled = synced || openedTrashed
      await shadowAll(window.changeSession ? sessionMainText() : activeFile ? shadow : getT()) // file tab: preview still compiles the document text
      if (pvStale(id, myDoc, myTplName)) return // stale: skip wasted full compile
      const compiler = await $typst.getCompiler()
      cmp = await compiler.compile({ mainFilePath: docMain(), format: 1, diagnostics: 'full' }) // 1 = pdf: bytes + diagnostics in one compile
    } finally { release() }
    if (pvStale(id, myDoc, myTplName)) return // stale: skip wasted pdfjs work
    doc = await pdfjsLib.getDocument({ data: cmp.result }).promise
    if (pvStale(id, myDoc, myTplName)) { doc.destroy(); return }
    const pages = [], texts = [], imgs = [] // double buffer: old pages stay visible until all new ones are ready (no flicker/scroll jump)
    pvImgNeed = pvHasImages() ? 1 : 0
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p), v = page.getViewport({ scale: 2 }), c = document.createElement('canvas')
      if (p === 1) pvPageSize = page.getViewport({ scale: 1 }) // width/page zoom works in the fallback too
      c.width = v.width; c.height = v.height // backing = viewport (scale 2), never touch
      c.setAttribute('role', 'img'); c.setAttribute('aria-label', t('preview.pageLabel', { n: p }))
      await page.render({ canvasContext: c.getContext('2d'), viewport: v }).promise
      sizeCanvas(c) // CSS width only, not canvas.width
      const tc = await page.getTextContent() // click anchors: each visible word knows its spot
      if (pvStale(id, myDoc, myTplName)) { try { doc.destroy() } catch (e) {} return }
      texts.push(pvBoxes(tc, v, page))
      imgs.push(pvImgNeed ? await pvPageImgs(page, v) : [])
      pages.push(c)
    }
    if (pvStale(id, myDoc, myTplName)) { try { doc.destroy() } catch (e) {} return }
    pvModeApply() // width/page zoom follows the fallback layout too
    for (const c of pages) sizeCanvas(c) // pvZoom just changed above: resize the new pages, not the old ones in the DOM
    if (pvStale(id, myDoc, myTplName)) { try { doc.destroy() } catch (e) {} return } // template/closed view: never swap a stale render in
    const st = preview.scrollTop // read at swap time: follow-scroll during render is kept
    if (!pvMetaClaim(id)) { try { doc.destroy() } catch (e) {} return } // an older fallback run that finishes late must never take the page state back from a newer one
    shownN = id
    preview.replaceChildren(...pages)
    try { oldPdf?.destroy() } catch (e) {} // only the document that was really on screen may be released here
    oldPdf = doc
    pvTexts = texts
    pvLinks = texts.map(() => []) // fallback: no annotation overlay (bare canvases)
    pvImgs = imgs
    try { pvTextDone = texts.map(() => true) } catch (e) {}
    preview.scrollTop = st
    pvSelfWrite(preview)
    if (settled) scrollApplyPreview() // fallback render of a reopened doc: back to its saved page + offset
    pvLoadOutline(doc, id).catch(() => {}) // badges keep the last outline until the new one is ready
    clearErr() // running again: clear marks
    lastInfra = false
  } catch (e) {
    if (doc && doc !== oldPdf) { try { doc.destroy() } catch (e2) {} } // failed before the swap: never leave an unshown document alive
    if (!pvStale(id, myDoc, myTplName) && id >= pvMetaGen) { // error: keep last render, red lines, never wrong empty text
      const diags = cmp ? (cmp.diagnostics || []).filter(d => d.severity === 'error') : e.diags || await errDiags()
      if (pvStale(id, myDoc, myTplName)) return
      cmpDiags = diags; paintErr()
      const firstMsg = (errLines[0] && errLines[0].msg || '').split('\n')[0].slice(0, 200)
      const lined = errLines.some(e => e.line)
      if (!$('preview').querySelector('canvas')) {
        const p = el('p', 'empty') // real message, not generic: package errors live in other files
        p.append(document.createTextNode(firstMsg ? t('preview.couldNotRender', { msg: firstMsg }) : t('preview.couldNotRenderBare')))
        const btn = el('button', null, t('preview.tryAgain')); btn.onclick = () => render(); p.appendChild(btn)
        $('preview').replaceChildren(p)
        if (firstMsg) { if (navigator.onLine !== false) toast(t('preview.typstError', { msg: firstMsg.slice(0, 140) })) } // offline: inline message suffices, no toast spam
        else if (navigator.onLine !== false) toast(t('preview.loadFailed'), () => render())
      } else if (errLines.length && !lined && errKey !== lastErrToast && navigator.onLine !== false) { lastErrToast = errKey; toast(t('preview.typstError', { msg: firstMsg.slice(0, 140) })) } // line errors: red marks + badge suffice, no toast per keystroke
      lastInfra = !errLines.length && !$('preview').querySelector('canvas') // infra (not content): watchdog retries
    }
  }
}
let lastErrToast = '' // same non-line error: toast once, not per render
let errKey = '', errLines = [], cmpDiags = [] // compiler errors: lint renders ranges (F1+F20), badge keeps one row per line
function keyForPath(path) { // compiler path -> tab key (null: package or unknown file, nowhere to jump)
  const n = String(path || '').replace(/^\//, '')
  if (!n) return null
  if (/(^|\/)__doc__\.typ$/.test(n)) return ''
  return lastFiles.some(x => x.path === n) ? n : null
}
function clearErr() { errKey = ''; errLines = []; cmpDiags = []; errTipHide(); cm.dispatch({ effects: setErrLine.of(RangeSet.of([])) }); cm.dispatch(setDiagnostics(cm.state, [])); updErrBadge() }
async function errDiags() { // fallback only: pre-compile failure (render reuses its own compile)
  if (!typstReady()) return []
  try {
    const r = await (await $typst.getCompiler()).compile({ mainFilePath: docMain(), diagnostics: 'full' }) // vector default is fine here, diagnostics is what matters
    return (r.diagnostics || []).filter(d => d.severity === 'error')
  } catch (err) { return [{ severity: 'error', message: String((err && err.message) || err || t('preview.compileFailed')) }] }
}
// <diagRange>
function diagRange(d, doc) { // F20: real column ranges from compiler diagnostics (0-based) -> doc offsets; null = no position in this doc
  if (!d || !doc || doc.lines < 1) return null
  let sl = -1, sc = 0, el = -1, ec = 0, explicit = true
  const raw = d.range != null ? d.range : (d.span != null ? d.span : d.location)
  if (typeof raw === 'string') {
    let m = raw.match(/(\d+)\s*:\s*(\d+)\s*[-–;]\s*(\d+)\s*:\s*(\d+)/) // "sl:sc-el:ec"
    if (m) { sl = +m[1]; sc = +m[2]; el = +m[3]; ec = +m[4] }
    else if ((m = raw.match(/(\d+)\s*:\s*(\d+)/))) { sl = +m[1]; sc = +m[2]; el = sl; ec = sc } // point: "sl:sc"
    else if ((m = raw.match(/(\d+)/))) { sl = +m[1]; sc = 0; el = sl; ec = -1; explicit = false } // line only: whole line (legacy)
  } else if (raw && typeof raw === 'object') {
    const num = v => { const n = +v; return Number.isFinite(n) ? n : null }
    const s = raw.start != null ? raw.start : raw, e = raw.end != null ? raw.end : raw
    const so = s && typeof s === 'object' ? s : null, eo = e && typeof e === 'object' ? e : null
    if (so && (num(so.line) != null)) {
      sl = num(so.line); sc = num(so.column != null ? so.column : so.col) || 0
      el = eo && num(eo.line) != null ? num(eo.line) : sl; ec = eo && (num(eo.column != null ? eo.column : eo.col) != null) ? num(eo.column != null ? eo.column : eo.col) : sc
    } else if (num(raw.startLine) != null || num(raw.line) != null) {
      sl = num(raw.startLine) != null ? num(raw.startLine) : num(raw.line)
      sc = num(raw.startColumn) != null ? num(raw.startColumn) : (num(raw.startCol) != null ? num(raw.startCol) : (num(raw.column) != null ? num(raw.column) : (num(raw.col) || 0)))
      el = num(raw.endLine) != null ? num(raw.endLine) : sl
      ec = num(raw.endColumn) != null ? num(raw.endColumn) : (num(raw.endCol) != null ? num(raw.endCol) : (raw.end != null && typeof raw.end !== 'object' && num(raw.end) != null ? num(raw.end) : sc))
    } else if (num(raw.from) != null && num(raw.to) != null && raw.line == null) {
      const bf = Math.max(0, Math.min(doc.length, num(raw.from))), bt = Math.max(0, Math.min(doc.length, Math.max(bf + 1, num(raw.to)))), bl = doc.lineAt(bf)
      return { from: bf, to: bt, line: bl.number, col: bf - bl.from + 1, explicit: true } // bare offsets: line/col from the doc, not hardcoded
    }
  } else if (typeof d.line === 'number') { sl = d.line; sc = typeof d.column === 'number' ? d.column : (typeof d.col === 'number' ? d.col : 0); el = typeof d.endLine === 'number' ? d.endLine : sl; ec = typeof d.endColumn === 'number' ? d.endColumn : (typeof d.endCol === 'number' ? d.endCol : sc) } // top-level line/col shape
  if (sl < 0) return null
  const last = doc.lines - 1
  sl = Math.max(0, Math.min(last, sl)); el = Math.max(0, Math.min(last, el < 0 ? sl : el))
  if (el < sl || (el === sl && ec < sc && ec >= 0)) { const tl = sl; sl = el; el = tl; const tc = sc; sc = ec < 0 ? 0 : ec; ec = tc } // reversed: normalize
  const sLine = doc.line(sl + 1), eLine = doc.line(el + 1)
  const sLen = sLine.to - sLine.from, eLen = eLine.to - eLine.from
  sc = Math.max(0, Math.min(sLen, sc))
  let from = sLine.from + sc, to
  if (ec < 0) to = eLine.to // whole line (legacy): no column info
  else to = eLine.from + Math.max(0, Math.min(eLen, ec))
  if (to <= from) { to = Math.min(sLine.to, from + 1); if (to <= from) to = Math.min(doc.length, from + 1) } // point/empty: widen to 1 char
  if (to <= from) {
    if (doc.length < 1 || from < doc.length) return null // empty doc edge: nothing to mark
    from = doc.length - 1; to = doc.length // empty span at EOF (e.g. lone `#` with no trailing newline): anchor on the last char instead of dropping the mark
    const bl = doc.lineAt(from); sl = bl.number - 1; sc = from - bl.from
  }
  return { from, to, line: sl + 1, col: sc + 1, explicit }
}
// </diagRange>
function diagText(d, quoted) { // Typst reports a missing file as "failed to load file (access denied)": name the file instead
  const m = String((d && d.message) || '')
  if (!/failed to load file|file not found|access denied/i.test(m)) return m || t('preview.typstErrorBare')
  const path = ((quoted || '').match(/"([^"\n]+)"/) || [])[1]
  return path ? t('preview.fileMissing', { path }) : t('preview.fileMissingBare')
}
function paintErr() { // compile errors via lint (F1): every column range renders (F20), badge keeps one row per line
  const doc = cm.state.doc, diags = [], byLine = new Map(), general = []
  for (const d of cmpDiags) {
    const r = d && d.path === tabPath(activeFile) ? diagRange(d, doc) : null // marks for the text in the editor (the document text or the open tab)
    const msg = diagText(d, r ? doc.sliceString(r.from, r.to) : '')
    if (r) {
      diags.push({ from: r.from, to: r.to, severity: 'error', message: msg + (d.hints && d.hints.length ? '\n' + d.hints.map(h => '→ ' + h).join('\n') : ''), source: 'typst' })
      if (!byLine.has(r.line)) byLine.set(r.line, { line: r.line, col: r.explicit ? r.col : 0, from: r.from, to: r.to, raw: msg, msg: msg + t('preview.lineSuffix', { line: r.line, col: r.explicit ? ':' + r.col : '' }) })
    } else { // foreign file (package) or no position: no mark possible, but never drop it
      let where = (d && d.package ? d.package + ' ' : '') + (d && d.path && !/(^|\/)__doc__\.typ$/.test(d.path) ? d.path : '')
      const at = String((d && (d.range || d.span || d.location)) || '').match(/(\d+)/)
      if (where && at) where += ':' + (+at[1] + 1)
      const full = (where ? where + ' · ' : '') + msg
      if (!general.some(g => g.msg === full)) general.push({ line: 0, col: 0, from: -1, raw: msg, msg: full, tab: keyForPath(d && d.path), jl: at ? +at[1] + 1 : 0 })
    }
  }
  const keyOf = d => { // stable across compiles: object ranges need JSON (String() collapses them to "[object Object]")
    let r = ''
    try { const v = d && (d.range != null ? d.range : (d.span != null ? d.span : d.location)); r = v != null && typeof v === 'object' ? JSON.stringify(v) : String(v || '') } catch (_) { r = '[unserializable]' }
    const p = d ? [d.line, d.column, d.col, d.endLine, d.endColumn, d.endCol].map(v => v != null ? v : '').join(',') : ''
    return ((d && d.path) || '') + '|' + r + '|' + String(p) + '|' + ((d && d.message) || '')
  }
  const key = activeFile + '\u0003' + cmpDiags.map(keyOf).join('\n') + '\u0004' + cmpWarns.map(keyOf).join('\n')
  if (key === errKey) return // nothing new: no dispatch, no loop (lint maps positions across edits)
  errKey = key
  for (const d of cmpWarns) { // warnings: only for the text in the editor, yellow squiggle + message on hover
    const r = d && d.path === tabPath(activeFile) ? diagRange(d, doc) : null
    if (r) diags.push({ from: r.from, to: r.to, severity: 'warning', message: (d.message || '') + (d.hints && d.hints.length ? '\n' + d.hints.map(h => '→ ' + h).join('\n') : ''), source: 'typst' })
  }
  errLines = [...byLine].map(([, e]) => e).sort((a, b) => a.line - b.line).concat(general)
  const lineDeco = []
  for (const [, e] of byLine) { try {
    const ln = doc.line(e.line)
    lineDeco.push(Decoration.line({ class: 'cm-errLine' }).range(ln.from))
    if (ln.to > ln.from) lineDeco.push(Decoration.mark({ class: 'cm-errMark', attributes: { 'data-err': e.msg, 'data-line': String(e.line) } }).range(ln.from, Math.max(e.to || ln.from, ln.from + 1))) // trigger carrier: line start through error end (hover fires anywhere on the line)
    else if (ln.from < doc.length) lineDeco.push(Decoration.mark({ class: 'cm-errMark', attributes: { 'data-err': e.msg, 'data-line': String(e.line) } }).range(ln.from, ln.from + 1)) // empty error line: carrier on the newline keeps hover + cursor tooltip working
  } catch (_) {} }
  cm.dispatch({ effects: setErrLine.of(RangeSet.of(lineDeco, true)) })
  cm.dispatch(setDiagnostics(cm.state, diags))
  updErrBadge()
} // no cursor steal: typing stays put
function errLivePos(e) { // lint maps ranges across edits: jump to the live spot, fall back to the stored one
  if (e.from < 0) return -1
  let best = e.from, bestD = Infinity
  try { forEachDiagnostic(cm.state, (d, from) => { if (d.message !== e.raw) return; const dd = Math.abs(from - e.from); if (dd < bestD) { bestD = dd; best = from } }) } catch (_) {}
  return best
}
function updErrBadge() { // error counter in header: touch-friendly, hover not needed
  queueTabs() // per-tab error counts follow the compiler
  const b = $('eBadge')
  if (!b) return
  if (!errLines.length) { b.style.display = 'none'; if ($('pop').classList.contains('errs')) closePop(true); return }
  b.style.display = ''
  b.textContent = errLines.length === 1 ? t('preview.badgeOne', { n: errLines.length }) : t('preview.badgeMany', { n: errLines.length })
  b.title = t('preview.showErrors', { list: errLines.map(e => e.line ? t('preview.lineRef', { line: e.line, col: e.col ? ':' + e.col : '' }) : e.msg.split('\n')[0].slice(0, 60)).join(', ') })
  b.setAttribute('aria-label', b.title)
  const ep = $('pop'); if (ep.classList.contains('errs') && ep.style.display !== 'none') showErrList() // live: list follows the compiler
}
function showErrList() { // click badge: list errors, click row jumps to the exact spot
  if (!errLines.length) return
  hidePops(); errTipHide() // only one error surface at a time
  const eb = $('eBadge'); if (eb) { eb.setAttribute('aria-expanded', 'true'); if (!eb.getAttribute('aria-controls')) eb.setAttribute('aria-controls', 'pop') }
  const box = $('pop')
  box.replaceChildren()
  const hd = el('div', 'eh'); hd.appendChild(el('b', null, errLines.length === 1 ? t('preview.badgeOne', { n: errLines.length }) : t('preview.badgeMany', { n: errLines.length })))
  const cx = icoBtn('ib', ICO_X); cx.title = t('common.close'); cx.setAttribute('aria-label', t('common.close')); cx.onclick = () => closePop(true); hd.appendChild(cx)
  box.appendChild(hd)
  errLines.forEach(e => { // no line (package error): text row, nowhere to jump
    const r = el(e.line || e.tab != null ? 'button' : 'div', 'er')
    if (e.line) r.appendChild(el('span', 'ln', t('preview.errRow', { line: e.line, col: e.col ? ':' + e.col : '' })))
    r.appendChild(el('span', 'em', e.msg.split('\n')[0].replace(/ · (line|Zeile) \d+(:\d+)?$/, '')))
    if (!e.line && e.tab != null) r.onclick = async () => { await switchTab(e.tab); if (e.jl && e.jl <= cm.state.doc.lines) { const p = cm.state.doc.line(e.jl).from; cm.dispatch({ selection: { anchor: p } }); cmGlide(p); cm.focus() } }
    if (e.line) r.onclick = () => { const p = errLivePos(e); cm.dispatch({ selection: { anchor: Math.max(0, Math.min(cm.state.doc.length, p)) } }); cmGlide(p); cm.focus() } // list stays open: only the x closes it
    box.appendChild(r)
  })
  box.classList.add('errs')
  const hb = document.querySelector('header').getBoundingClientRect().bottom // always below the top bar, never over the title
  if (eb) { const rc = eb.getBoundingClientRect(); box.style.setProperty('--eTop', Math.round(hb + 8) + 'px'); box.style.setProperty('--eLeft', Math.round(Math.max(16, Math.min(rc.right - Math.min(440, innerWidth - 32), innerWidth - Math.min(440, innerWidth - 32) - 16))) + 'px') }
  box.style.display = 'block'; paintCardView()
}
document.addEventListener('pointerdown', e => { const p = $('pop'); if (p.classList.contains('errs') && p.style.display !== 'none' && !p.contains(e.target) && !e.target.closest('#eBadge')) closePop(true) }) // error list: x or outside click
try {
  const m = localStorage.getItem('typst_pv_mode')
  if (m === 'width' || m === 'page') pvZoomMode = m
  else if (m === 'pct' || localStorage.getItem('typst_pv') !== null) pvZoomMode = 'pct' // an explicit zoom wins over the page default
} catch (e) {}
function pvModeSet(m) { pvZoomMode = m; lsSet('typst_pv_mode', m); pvModePaint() } // explicit % (stepPv/Ctrl+0) always leaves fit modes
function pvModePaint() {
  const w = $('fitBtn'), p = $('fitPageBtn')
  if (w) w.classList.toggle('on', pvZoomMode === 'width')
  if (p) { p.classList.toggle('on', pvZoomMode === 'page'); p.setAttribute('aria-pressed', pvZoomMode === 'page' ? 'true' : 'false') }
}
function pvModeApply() { // width/page zoom follows layout (render + resize); % mode keeps pvZoom
  if (pvZoomMode === 'pct' || !pvPageSize) { pvModePaint(); return }
  const pv = $('preview')
  if (!pv) return
  if (pvZoomMode === 'width') {
    const avail = pv.clientWidth - 32
    if (avail > 0) pvZoom = Math.max(PV_MIN, Math.min(PV_MAX, Math.round(avail / pvPageSize.width * 100)))
  } else {
    const avail = pv.clientHeight - 92, width = pv.clientWidth - 32 // page fills the space above the zoom pill
    if (avail > 0 && width > 0) pvZoom = Math.max(PV_MIN, Math.min(PV_MAX, Math.floor(Math.min(avail / pvPageSize.height, width / pvPageSize.width) * 100)))
  }
  applyPv(); saveSet(); pvModePaint()
}
function pvQueueRescale() {
  clearTimeout(pvRescaleT)
  pvRescaleT = setTimeout(pvRescale, PV_RESCALE_MS)
}
function pvRescale() { // re-rasterize visible pages after zoom/DPR changes
  if (window.Present?.isOn() || !oldPdf || !pvSlots.length) return
  const pv = $('preview'), pr = pv.getBoundingClientRect(), pad = pr.height, id = pvMetaGen
  let retry = false
  for (const s of pvSlots) {
    if (!s.isConnected) continue
    const r = s.getBoundingClientRect()
    if (r.bottom < pr.top - pad || r.top > pr.bottom + pad) continue
    if (s.dataset.busy) { retry = true; continue }
    if (!s.dataset.done) continue
    const w = +s.dataset.w || (pvPageSize ? pvPageSize.width : 595), h = w * (+s.dataset.r || 1.414)
    const c = s.firstChild
    if (c && Math.abs((+c.dataset.s || 0) - pvRasterScale(w, h)) < 0.05) continue
    pvDraw(s, oldPdf, id, false, true).catch(() => {})
  }
  if (retry) pvQueueRescale()
}
function pvRelayout() {
  if (window.Present?.isOn()) return // any zoom change (pill, settings, Ctrl+0): slots follow, done canvases rescale
  if (!pvSlots.length || !pvPageSize) return
  for (const s of pvSlots) {
    const w = pvCssW(+s.dataset.w || pvPageSize.width)
    s.style.width = w + 'px'; s.style.height = (w * +s.dataset.r) + 'px'
    const c = s.firstChild
    if (c && s.dataset.done) pvFitCanvas(c) // sizeCanvas above assumed scale 2: corrected here
  }
  pvQueueRescale()
}
let pvBarDone = false
function pvBar() { // page-fit button next to fit-width (shell untouched: button built here)
  if (pvBarDone) return
  pvBarDone = true
  const f = $('fitBtn')
  if (!f) return
  const b = document.createElement('button')
  b.id = 'fitPageBtn'
  b.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="2" width="7" height="12" rx="1"/><path d="M1.5 5.5v5M1.5 5.5l1.3 1.3M1.5 5.5L.2 6.8M14.5 10.5v-5M14.5 10.5l1.3-1.3M14.5 10.5l-1.3-1.3"/></svg>'
  const tip = t('preview.zoomPage')
  b.title = tip; b.setAttribute('aria-label', tip); b.setAttribute('aria-pressed', 'false')
  b.setAttribute('data-i18n-title', 'preview.zoomPage'); b.setAttribute('data-i18n-aria', 'preview.zoomPage') // future language switch picks it up via applyI18n
  b.onclick = () => { pvModeSet('page'); pvModeApply(); pvRelayout() }
  f.after(b)
  f.onclick = () => { pvModeSet('width'); pvModeApply(); pvRelayout() } // replaces scale-2 fitPv: exact at any pvScale, immediate (no wait for next render)
  $('zMinus').addEventListener('click', () => pvModeSet('pct'))
  $('zPlus').addEventListener('click', () => pvModeSet('pct'))
  pvModePaint()
}
const zoomV0 = $('zoomV') // guarded: a missing node must never kill the rest of the module (boot)
if (zoomV0) new MutationObserver(() => pvRelayout()).observe(zoomV0, { childList: true, characterData: true, subtree: true }) // any zoom change relayouts slots
addEventListener('resize', () => { if (!window.Present?.isOn() && pvZoomMode !== 'pct' && pvPageSize) { pvModeApply(); pvRelayout() } })
new ResizeObserver(() => { if (pvZoomMode !== 'pct' && pvPageSize && !window.Present?.isOn()) { pvModeApply(); pvRelayout() } }).observe($('preview'))
;(function watchDpr() {
  matchMedia('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)').addEventListener('change', () => { pvQueueRescale(); watchDpr() }, { once: true })
})()
cm.scrollDOM.addEventListener('scroll', queueDocScroll)
$('preview').addEventListener('scroll', queueDocScroll)
addEventListener('pagehide', () => { clearTimeout(scrollT); saveDocScroll() }) // reload/close: drop the pending debounce, keep the spot
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { clearTimeout(scrollT); saveDocScroll() } })
