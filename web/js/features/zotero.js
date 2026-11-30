// Zotero Web API v3 integration: Settings, project .bib import/sync, and unified Cite Picker.
let zoteroStatus = null, zoteroStatusLoading = false, zoteroLibsCache = null, zoteroStatusUser = ''
const zoteroSyncing = new Set()

function zoteroResetSettings() {
  zoteroStatus = null
  zoteroLibsCache = null
  zoteroStatusUser = typeof user !== 'undefined' ? user : ''
}
window.zoteroResetSettings = zoteroResetSettings

function loadZoteroStatus(force = false) {
  const curUser = typeof user !== 'undefined' ? user : ''
  if (curUser !== zoteroStatusUser) {
    zoteroStatus = null
    zoteroLibsCache = null
    zoteroStatusUser = curUser
  }
  if (zoteroStatusLoading) return Promise.resolve(zoteroStatus)
  if (!force && zoteroStatus !== null) return Promise.resolve(zoteroStatus)
  zoteroStatusLoading = true
  return api('GET', '/api/zotero/status')
    .then(d => { if ((typeof user !== 'undefined' ? user : '') === curUser) zoteroStatus = d; return d })
    .catch(() => { zoteroStatus = { connected: false }; return zoteroStatus })
    .finally(() => {
      zoteroStatusLoading = false
      if ($('setPop')?.style.display !== 'none') renderSettings()
    })
}

function projectZoteroLink(projectId, path) {
  if (!projectId || !path || typeof projects === 'undefined') return null
  const p = projects.find(x => x.id === projectId)
  return p?.files?.find(f => f.path === path)?.zotero || null
}
window.projectZoteroLink = projectZoteroLink

function zoteroLinkLabel(link) {
  if (!link) return ''
  return link.collection_name ? `${link.library_name} / ${link.collection_name}` : (link.library_name || '')
}
window.zoteroLinkLabel = zoteroLinkLabel

function zoteroSlug(name) {
  const cleaned = String(name || '').normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()
  return cleaned || 'references'
}

function zoteroBuildCollectionTree(collections) {
  const byParent = new Map()
  for (const col of collections || []) {
    const parent = col.parent_key || ''
    if (!byParent.has(parent)) byParent.set(parent, [])
    byParent.get(parent).push(col)
  }
  const out = []
  const seen = new Set()
  const walk = (parent, depth) => {
    const kids = (byParent.get(parent) || []).slice().sort((a, b) => a.name.localeCompare(b.name))
    for (const col of kids) {
      if (seen.has(col.key)) continue
      seen.add(col.key)
      out.push({ ...col, depth })
      walk(col.key, depth + 1)
    }
  }
  walk('', 0)
  for (const col of collections || []) {
    if (!seen.has(col.key)) out.push({ ...col, depth: 0 })
  }
  return out
}

function zoteroSettingsView() {
  const wrap = el('div', 'grp')
  wrap.appendChild(el('h4', null, t('zotero.title')))
  const sec = el('div', 'sec')
  wrap.appendChild(sec)

  if (zoteroStatus === null) {
    sec.appendChild(el('div', 'val', t('settings.loading')))
    if (!zoteroStatusLoading) loadZoteroStatus(true)
    return wrap
  }

  if (zoteroStatus.connected) {
    const info = el('div', 'zoteroStatusRow')
    const meta = el('div', 'zoteroStatusMeta')
    const who = zoteroStatus.zotero_username || zoteroStatus.zotero_user_id
    meta.appendChild(el('b', null, t('zotero.connectedAs', { name: who, id: zoteroStatus.zotero_user_id })))
    if (zoteroStatus.connected_at) {
      meta.appendChild(el('span', 'val', t('zotero.connectedAt', { date: shortD(zoteroStatus.connected_at) })))
    }
    const disc = el('button', 'btnSecondary', t('zotero.disconnect'))
    disc.type = 'button'
    disc.onclick = async e => {
      e.stopPropagation()
      if (disc.disabled) return
      if (!await ask(t('zotero.disconnectConfirm'), { noInput: true, danger: true, ok: t('zotero.disconnect') })) return
      disc.disabled = true
      try {
        await api('DELETE', '/api/zotero/disconnect')
        zoteroStatus = { connected: false }
        zoteroLibsCache = null
        toast(t('zotero.disconnected'))
        renderSettings()
      } catch (err) {
        settingsError(err.message)
      } finally {
        disc.disabled = false
      }
    }
    info.append(meta, disc)
    sec.appendChild(info)
    return wrap
  }

  const form = el('div', 'accountForm')
  const hint = el('p', 'keyHelp', t('zotero.connectHint'))
  const link = el('a', 'zoteroExtLink', t('zotero.createKeyLink'))
  link.href = 'https://www.zotero.org/settings/keys/new'
  link.target = '_blank'
  link.rel = 'noopener noreferrer'
  const field = el('label', 'accountField')
  const inp = el('input')
  inp.type = 'password'
  inp.autocomplete = 'off'
  inp.placeholder = t('zotero.apiKeyPh')
  inp.setAttribute('aria-label', t('zotero.apiKeyLabel'))
  inp.dataset.settingField = 'zoteroApiKey'
  field.append(el('span', null, t('zotero.apiKeyLabel')), inp)
  const btn = el('button', null, t('zotero.connect'))
  btn.type = 'button'
  const submit = async e => {
    if (e) e.stopPropagation()
    if (btn.disabled) return
    const key = inp.value.trim()
    if (!key) { settingsError(t('zotero.needApiKey')); inp.focus(); return }
    btn.disabled = true
    btn.textContent = t('zotero.connecting')
    try {
      const res = await api('POST', '/api/zotero/connect', { api_key: key })
      inp.value = ''
      zoteroStatus = res
      zoteroLibsCache = null
      toast(t('zotero.connected'))
      renderSettings()
    } catch (err) {
      settingsError(err.message)
      btn.disabled = false
      btn.textContent = t('zotero.connect')
    }
  }
  btn.onclick = submit
  inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); submit(e) } }
  form.append(hint, link, field, btn)
  sec.appendChild(form)
  return wrap
}
window.zoteroSettingsView = zoteroSettingsView

function openZoteroModal(title, contentEl, opts = {}) {
  const prev = document.activeElement
  const overlay = el('div', 'zoteroOverlay')
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-modal', 'true')
  const card = el('div', 'zoteroCard' + (opts.wide ? ' wide' : ''))
  const top = el('div', 'mTop')
  const heading = el('b', null, title)
  heading.id = 'zoteroModalTitle'
  overlay.setAttribute('aria-labelledby', heading.id)
  const closeBtn = icoBtn('zoteroClose', ICO_X)
  closeBtn.type = 'button'
  closeBtn.title = t('common.close')
  closeBtn.setAttribute('aria-label', t('common.close'))
  top.append(heading, closeBtn)
  card.append(top, contentEl)
  overlay.appendChild(card)
  document.body.appendChild(overlay)
  modalInert(true)
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    removeEventListener('keydown', onKey, true)
    overlay.remove()
    modalInert(false)
    if (prev && document.contains(prev)) prev.focus?.()
    opts.onClose?.()
  }
  const onKey = e => {
    if (e.key === 'Escape' && $('modal')?.style.display === 'none') {
      e.preventDefault()
      e.stopPropagation()
      close()
    }
  }
  addEventListener('keydown', onKey, true)
  closeBtn.onclick = close
  overlay.onclick = e => { if (e.target === overlay) close() }
  return { overlay, card, close }
}

async function openZoteroImport(project, folder = '') {
  if (!project) return
  const status = await loadZoteroStatus(true)
  if (!status?.connected) {
    const body = el('div', 'mBody zoteroForm')
    body.appendChild(el('p', 'mText', t('zotero.notConnectedHint')))
    const row = el('div', 'mRow')
    const cancel = el('button', 'btnSecondary', t('common.cancel'))
    cancel.type = 'button'
    const go = el('button', null, t('zotero.openSettings'))
    go.type = 'button'
    row.append(cancel, go)
    body.appendChild(row)
    const dlg = openZoteroModal(t('zotero.notConnectedTitle'), body)
    cancel.onclick = dlg.close
    go.onclick = () => { dlg.close(); window.openSettingsCategory?.('integrations') }
    setTimeout(() => go.focus(), 20)
    return
  }

  const body = el('div', 'mBody zoteroForm')
  const libLab = el('label', 'zoteroField')
  libLab.appendChild(el('span', null, t('zotero.library')))
  const libSel = el('select')
  libSel.disabled = true
  libSel.appendChild(el('option', null, t('zotero.loadingLibraries')))
  libLab.appendChild(libSel)

  const colLab = el('label', 'zoteroField')
  colLab.appendChild(el('span', null, t('zotero.collection')))
  const colSel = el('select')
  colSel.disabled = true
  colSel.appendChild(el('option', null, t('zotero.entireLibrary')))
  colLab.appendChild(colSel)

  const fileLab = el('label', 'zoteroField')
  fileLab.appendChild(el('span', null, t('zotero.targetFile')))
  const fileInp = el('input')
  fileInp.type = 'text'
  fileInp.maxLength = 240
  fileInp.placeholder = t('zotero.targetFilePh')
  const defaultPath = (folder ? folder + '/' : '') + 'references.bib'
  fileInp.value = defaultPath
  fileLab.appendChild(fileInp)

  const errBox = el('div', 'zoteroErr')
  errBox.hidden = true

  const row = el('div', 'mRow')
  const cancel = el('button', 'btnSecondary', t('common.cancel'))
  cancel.type = 'button'
  const submit = el('button', null, t('zotero.importBtn'))
  submit.type = 'button'
  submit.disabled = true
  row.append(cancel, submit)

  body.append(libLab, colLab, fileLab, errBox, row)
  const dlg = openZoteroModal(t('zotero.importTitle'), body)
  cancel.onclick = dlg.close

  let libs = []
  let cols = []
  let userEditedName = false
  let colReqSeq = 0
  fileInp.oninput = () => { userEditedName = true }

  const showErr = msg => {
    errBox.textContent = msg || ''
    errBox.hidden = !msg
  }

  const updateSuggestedName = () => {
    if (userEditedName) return
    const colKey = colSel.value
    const col = cols.find(c => c.key === colKey)
    const stem = col ? zoteroSlug(col.name) : 'references'
    fileInp.value = (folder ? folder + '/' : '') + stem + '.bib'
  }

  const loadCols = async lib => {
    const seq = ++colReqSeq
    colSel.disabled = true
    colSel.replaceChildren(el('option', null, t('zotero.loadingCollections')))
    showErr('')
    try {
      const r = await api('GET', `/api/zotero/libraries/${encodeURIComponent(lib.type)}/${encodeURIComponent(lib.id)}/collections`)
      if (seq !== colReqSeq) return
      cols = zoteroBuildCollectionTree(r.collections || [])
      colSel.replaceChildren()
      const allOpt = el('option', null, t('zotero.entireLibrary'))
      allOpt.value = ''
      colSel.appendChild(allOpt)
      for (const c of cols) {
        const opt = el('option', null, '\u00A0\u00A0'.repeat(c.depth) + c.name)
        opt.value = c.key
        colSel.appendChild(opt)
      }
      colSel.disabled = false
      updateSuggestedName()
    } catch (e) {
      if (seq !== colReqSeq) return
      cols = []
      colSel.replaceChildren()
      const allOpt = el('option', null, t('zotero.entireLibrary'))
      allOpt.value = ''
      colSel.appendChild(allOpt)
      colSel.disabled = false
      showErr(e.message)
    }
  }

  libSel.onchange = () => {
    const lib = libs[libSel.selectedIndex]
    if (lib) loadCols(lib)
  }
  colSel.onchange = updateSuggestedName

  const doImport = async (overwrite = false) => {
    const lib = libs[libSel.selectedIndex]
    if (!lib) return
    let target = fileInp.value.trim().replace(/^\/+/, '')
    if (!target) target = defaultPath
    if (!target.toLowerCase().endsWith('.bib')) target += '.bib'
    const colKey = colSel.value
    const col = cols.find(c => c.key === colKey)
    submit.disabled = true
    submit.textContent = t('zotero.importing')
    showErr('')
    try {
      const res = await api('POST', `/api/projects/${project.id}/zotero/link`, {
        path: target,
        library_type: lib.type,
        library_id: lib.id,
        library_name: lib.type === 'user' ? t('zotero.myLibrary') : lib.name,
        collection_key: colKey,
        collection_name: col ? col.name : '',
        overwrite,
      })
      dlg.close()
      shut.delete('project:' + project.id)
      saveShut()
      await sidebarFresh()
      if (docProject === project.id) {
        filesDirty = true
        await loadProjectFiles(true)
        if (activeFile === res.path) {
          await loadTabTheirs(docId, res.path)
          window.refreshBibAfterSync?.()
        }
        queueRender()
      }
      toast(t(res.truncated ? 'zotero.importedTruncated' : 'zotero.imported', { n: res.item_count, path: res.path }))
    } catch (e) {
      if (e.status === 409 && !overwrite) {
        submit.disabled = false
        submit.textContent = t('zotero.importBtn')
        if (await ask(t('zotero.overwriteConfirm', { path: target }), { noInput: true, ok: t('zotero.overwrite') })) {
          return doImport(true)
        }
        return
      }
      showErr(e.message)
      submit.disabled = false
      submit.textContent = t('zotero.importBtn')
    }
  }
  submit.onclick = () => doImport(false)
  fileInp.onkeydown = e => { if (e.key === 'Enter' && !submit.disabled) { e.preventDefault(); doImport(false) } }

  try {
    const r = await api('GET', '/api/zotero/libraries')
    libs = r.libraries || []
    zoteroLibsCache = libs
    libSel.replaceChildren()
    for (const lib of libs) {
      const label = lib.type === 'user' ? t('zotero.myLibrary') : lib.name
      const opt = el('option', null, label)
      opt.value = `${lib.type}:${lib.id}`
      libSel.appendChild(opt)
    }
    libSel.disabled = false
    submit.disabled = !libs.length
    if (libs.length) await loadCols(libs[0])
    setTimeout(() => libSel.focus(), 20)
  } catch (e) {
    libSel.replaceChildren()
    showErr(e.message)
  }
}
window.openZoteroImport = openZoteroImport

async function syncZoteroFile(projectId, path) {
  const key = projectId + ':' + path
  if (zoteroSyncing.has(key)) return
  zoteroSyncing.add(key)
  window.syncZoteroToolbarState?.()
  try {
    if (docProject === projectId && activeFile === path && tabDirty) {
      if (!await flushTab()) return
    }
    let res
    try {
      res = await api('POST', `/api/projects/${projectId}/zotero/sync`, { path, force: false })
    } catch (e) {
      if (e.status === 409) {
        if (!await ask(t('zotero.localChangesConfirm', { path }), { noInput: true, danger: true, ok: t('zotero.overwrite') })) return
        res = await api('POST', `/api/projects/${projectId}/zotero/sync`, { path, force: true })
      } else {
        throw e
      }
    }
    await sidebarFresh()
    if (res.unchanged) {
      toast(t('zotero.upToDate'))
      return
    }
    if (docProject === projectId) {
      filesDirty = true
      await loadProjectFiles(true)
      if (activeFile === path) {
        await loadTabTheirs(docId, path)
        window.refreshBibAfterSync?.()
      }
      queueRender()
    }
    toast(t('zotero.synced', { n: res.item_count, path: res.path }))
  } catch (e) {
    toast(e.message, null, null, 5000, 'error')
  } finally {
    zoteroSyncing.delete(key)
    window.syncZoteroToolbarState?.()
  }
}
window.syncZoteroFile = syncZoteroFile
window.isZoteroSyncing = (projectId, path) => zoteroSyncing.has(projectId + ':' + path)

async function unlinkZoteroFile(projectId, path) {
  if (!await ask(t('zotero.unlinkConfirm', { path }), { noInput: true, ok: t('zotero.unlinkAction') })) return
  try {
    await api('DELETE', `/api/projects/${projectId}/zotero/link?path=${encodeURIComponent(path)}`)
    await sidebarFresh()
    window.syncZoteroToolbarState?.()
    toast(t('zotero.unlinked'))
  } catch (e) {
    toast(e.message, null, null, 5000, 'error')
  }
}
window.unlinkZoteroFile = unlinkZoteroFile

function defaultCiteBibPath() {
  const docText = (ytext?.toString() || shadow || '')
  const m = docText.match(/#bibliography\s*\(\s*"([^"]+\.bib)"/i)
  if (m) {
    const raw = m[1].trim()
    const resolved = raw.startsWith('/') ? raw.slice(1) : (docFolder ? docFolder + '/' + raw : raw)
    if (lastFiles.some(f => f.path === resolved)) return resolved
  }
  const existing = lastFiles.find(f => /\.bib$/i.test(f.path))
  if (existing) return existing.path
  return (docFolder ? docFolder + '/' : '') + 'references.bib'
}

function collectLocalCiteEntries() {
  return lastFiles.flatMap(f => {
    const content = cachedText(f.path)
    if (/\.bib$/i.test(f.path)) {
      return parseBib(content).filter(e => e.key).map(e => ({
        key: e.key,
        title: bibField(e, 'title')?.value || '',
        author: bibField(e, 'author')?.value || bibField(e, 'editor')?.value || '',
        year: bibField(e, 'year')?.value || bibField(e, 'date')?.value || '',
        path: f.path,
      }))
    }
    if (/\.ya?ml$/i.test(f.path)) {
      try {
        const entries = CMV.parseYaml(content)
        return Object.entries(entries || {})
          .filter(([, v]) => v && typeof v === 'object' && typeof v.type === 'string')
          .map(([key, v]) => ({ key, title: String(v.title || ''), author: '', year: String(v.date || ''), path: f.path }))
      } catch (e) {}
    }
    return []
  })
}

async function openCitePicker() {
  if (!docId || !/\.typ$/i.test(tabName(activeFile)) || !cm.state.facet(EditorView.editable)) return
  const snap = { doc: docId, project: docProject, resource: tplName, file: activeFile, folder: docFolder, epoch: openN }
  const isStillCurrent = () => docId === snap.doc && docProject === snap.project && tplName === snap.resource && activeFile === snap.file && openN === snap.epoch && cm.state.facet(EditorView.editable)

  const localEntries = collectLocalCiteEntries()
  const status = await loadZoteroStatus(false)
  let mode = localEntries.length ? 'project' : (status?.connected ? 'zotero' : 'project')

  const body = el('div', 'mBody citePicker')
  const tabs = el('div', 'citeTabs')
  tabs.setAttribute('role', 'tablist')
  const tabProj = el('button', 'citeTab', t('zotero.tabProject'))
  tabProj.type = 'button'; tabProj.setAttribute('role', 'tab')
  const tabZot = el('button', 'citeTab', t('zotero.tabZotero'))
  tabZot.type = 'button'; tabZot.setAttribute('role', 'tab')
  tabs.append(tabProj, tabZot)

  const pane = el('div', 'citePane')
  body.append(tabs, pane)
  const dlg = openZoteroModal(t('zotero.citeTitle'), body, { wide: true })

  const insertKey = (key, bibPath) => {
    if (!isStillCurrent()) return
    const ref = refTo(bibPath, snap.folder)
    if (!(ytext?.toString() || shadow).includes('"' + ref + '"')) mainAppend(`#bibliography("${ref}")`)
    addTpl('@' + key)
  }

  const state = { libVal: 'all:', bibPath: defaultCiteBibPath(), query: '' }

  const renderProjectPane = () => {
    pane.replaceChildren()
    const inp = el('input', 'citeSearch')
    inp.type = 'search'
    inp.placeholder = t('zotero.searchProjectPh')
    inp.setAttribute('aria-label', inp.placeholder)
    const list = el('div', 'citeList')
    pane.append(inp, list)

    const paint = () => {
      list.replaceChildren()
      const q = inp.value.trim().toLowerCase()
      const filtered = localEntries.filter(e =>
        !q || e.key.toLowerCase().includes(q) || e.title.toLowerCase().includes(q) ||
        e.author.toLowerCase().includes(q) || e.path.toLowerCase().includes(q)
      )
      if (!filtered.length) {
        list.appendChild(el('div', 'citeEmpty', t(localEntries.length ? 'editor.noEntriesFound' : 'zotero.noProjectEntries')))
        return
      }
      for (const item of filtered.slice(0, 80)) {
        const b = el('button', 'citeHit')
        b.type = 'button'
        const top = el('div', 'citeHitTop')
        top.append(el('span', 'citeKey', '@' + item.key), el('span', 'citeFile', item.path))
        b.appendChild(top)
        if (item.title) b.appendChild(el('div', 'citeTitle', item.title))
        const sub = [item.author, item.year].filter(Boolean).join(' · ')
        if (sub) b.appendChild(el('div', 'citeMeta', sub))
        b.onclick = () => { dlg.close(); insertKey(item.key, item.path) }
        list.appendChild(b)
      }
    }
    inp.oninput = paint
    inp.onkeydown = e => {
      if (e.key === 'Enter') {
        const first = list.querySelector('button.citeHit')
        if (first) { e.preventDefault(); first.click() }
      }
    }
    paint()
    setTimeout(() => inp.focus(), 20)
  }

  const renderZoteroPane = () => mountZoteroSearchPane(pane, {
    dlg,
    state,
    showBibSelect: true,
    onPick: async item => {
      const res = await api('POST', `/api/projects/${snap.project}/zotero/cite`, {
        library_type: item.library_type,
        library_id: item.library_id,
        item_key: item.item_key,
        bib_path: state.bibPath,
      })
      dlg.close()
      if (res.added) {
        filesDirty = true
        await loadProjectFiles(true)
        sidebarFresh().catch(() => {})
      }
      insertKey(res.key, res.bib_path)
      toast(t(res.added ? 'zotero.citedAdded' : 'zotero.citedExisting', { key: res.key, path: res.bib_path }))
    },
  })

  const switchMode = next => {
    mode = next
    tabProj.classList.toggle('on', mode === 'project')
    tabProj.setAttribute('aria-selected', String(mode === 'project'))
    tabZot.classList.toggle('on', mode === 'zotero')
    tabZot.setAttribute('aria-selected', String(mode === 'zotero'))
    if (mode === 'project') renderProjectPane()
    else renderZoteroPane()
  }
  tabProj.onclick = () => switchMode('project')
  tabZot.onclick = () => switchMode('zotero')
  switchMode(mode)
}
window.openCitePicker = openCitePicker

async function mountZoteroSearchPane(pane, { dlg, state, showBibSelect, onPick }) {
  pane.replaceChildren()
  const st = await loadZoteroStatus(false)
  if (!st?.connected) {
    const box = el('div', 'citeDisconnected')
    box.appendChild(el('p', 'mText', t('zotero.notConnectedHint')))
    const go = el('button', null, t('zotero.openSettings'))
    go.type = 'button'
    go.onclick = () => { dlg.close(); window.openSettingsCategory?.('integrations') }
    box.appendChild(go)
    pane.appendChild(box)
    setTimeout(() => go.focus(), 20)
    return
  }

  const controls = el('div', 'citeControls' + (showBibSelect ? '' : ' single'))
  const libSel = el('select')
  libSel.setAttribute('aria-label', t('zotero.library'))
  const allOpt = el('option', null, t('zotero.allLibraries'))
  allOpt.value = 'all:'
  libSel.appendChild(allOpt)
  controls.appendChild(libSel)

  if (showBibSelect) {
    const bibSel = el('select')
    bibSel.setAttribute('aria-label', t('zotero.targetBib'))
    const bibPaths = [...new Set([...lastFiles.filter(f => /\.bib$/i.test(f.path)).map(f => f.path), state.bibPath])]
    for (const bp of bibPaths) {
      const opt = el('option', null, bp)
      opt.value = bp
      if (bp === state.bibPath) opt.selected = true
      bibSel.appendChild(opt)
    }
    bibSel.onchange = () => { state.bibPath = bibSel.value }
    controls.appendChild(bibSel)
  }

  const inp = el('input', 'citeSearch')
  inp.type = 'search'
  inp.value = state.query
  inp.placeholder = t('zotero.searchZoteroPh')
  inp.setAttribute('aria-label', inp.placeholder)
  const list = el('div', 'citeList')
  pane.append(controls, inp, list)

  const populateLibs = libs => {
    libSel.replaceChildren()
    const ao = el('option', null, t('zotero.allLibraries'))
    ao.value = 'all:'
    libSel.appendChild(ao)
    for (const lib of libs || []) {
      const opt = el('option', null, lib.type === 'user' ? t('zotero.myLibrary') : lib.name)
      opt.value = `${lib.type}:${lib.id}`
      if (opt.value === state.libVal) opt.selected = true
      libSel.appendChild(opt)
    }
  }
  if (zoteroLibsCache) populateLibs(zoteroLibsCache)
  else {
    api('GET', '/api/zotero/libraries')
      .then(r => { zoteroLibsCache = r.libraries || []; populateLibs(zoteroLibsCache) })
      .catch(() => {})
  }

  let searchTimer = 0
  let searchSeq = 0
  const runSearch = async () => {
    const q = inp.value.trim()
    state.query = q
    clearTimeout(searchTimer)
    if (!q) {
      list.replaceChildren(el('div', 'citeEmpty', t('zotero.typeToSearch')))
      return
    }
    const seq = ++searchSeq
    list.replaceChildren(el('div', 'citeEmpty', t('zotero.searching')))
    const [lt, lid] = (libSel.value || 'all:').split(':')
    const qs = new URLSearchParams({ q, library_type: lt || 'all', library_id: lid || '', limit: '25' })
    try {
      const r = await api('GET', '/api/zotero/search?' + qs.toString())
      if (seq !== searchSeq) return
      const hits = r.items || []
      list.replaceChildren()
      if (!hits.length) {
        list.appendChild(el('div', 'citeEmpty', t('zotero.noZoteroHits')))
        return
      }
      for (const item of hits) {
        const b = el('button', 'citeHit')
        b.type = 'button'
        const top = el('div', 'citeHitTop')
        top.appendChild(el('span', 'citeTitle', item.title))
        if (item.citekey) top.appendChild(el('span', 'citeKey', '@' + item.citekey))
        b.appendChild(top)
        const metaParts = [item.authors, item.year, item.library_name].filter(Boolean)
        if (metaParts.length) b.appendChild(el('div', 'citeMeta', metaParts.join(' · ')))
        b.onclick = async () => {
          if (b.disabled) return
          b.disabled = true
          try {
            await onPick(item)
          } catch (err) {
            b.disabled = false
            toast(err.message, null, null, 5000, 'error')
          }
        }
        list.appendChild(b)
      }
    } catch (e) {
      if (seq !== searchSeq) return
      list.replaceChildren(el('div', 'citeEmpty zoteroErr', e.message))
    }
  }

  libSel.onchange = () => { state.libVal = libSel.value; if (inp.value.trim()) runSearch() }
  inp.oninput = () => {
    clearTimeout(searchTimer)
    if (!inp.value.trim()) { state.query = ''; list.replaceChildren(el('div', 'citeEmpty', t('zotero.typeToSearch'))); return }
    searchTimer = setTimeout(runSearch, 300)
  }
  inp.onkeydown = e => {
    if (e.key === 'Enter') {
      e.preventDefault()
      const first = list.querySelector('button.citeHit')
      if (first) first.click()
      else runSearch()
    }
  }
  if (state.query) runSearch()
  else list.appendChild(el('div', 'citeEmpty', t('zotero.typeToSearch')))
  setTimeout(() => inp.focus(), 20)
}

async function openZoteroBibImport(projectId, bibPath) {
  if (!projectId || !bibPath || !cm.state.facet(EditorView.editable)) return
  const snap = { doc: docId, project: projectId, file: bibPath, epoch: openN }
  const body = el('div', 'mBody citePicker')
  const pane = el('div', 'citePane')
  body.appendChild(pane)
  const dlg = openZoteroModal(t('zotero.importCitationTitle', { path: bibPath }), body, { wide: true })
  const state = { libVal: 'all:', bibPath, query: '' }
  await mountZoteroSearchPane(pane, {
    dlg,
    state,
    showBibSelect: false,
    onPick: async item => {
      if (docProject === snap.project && activeFile === snap.file && tabDirty) {
        if (!await flushTab()) return
      }
      const res = await api('POST', `/api/projects/${snap.project}/zotero/cite`, {
        library_type: item.library_type,
        library_id: item.library_id,
        item_key: item.item_key,
        bib_path: snap.file,
      })
      dlg.close()
      if (res.added) {
        filesDirty = true
        await loadProjectFiles(true)
        if (docId === snap.doc && docProject === snap.project && activeFile === snap.file && openN === snap.epoch) {
          await loadTabTheirs(snap.doc, snap.file)
          window.refreshBibAfterSync?.(res.key)
        }
        sidebarFresh().catch(() => {})
        queueRender()
        toast(t('zotero.citedAdded', { key: res.key, path: res.bib_path }))
      } else {
        if (docId === snap.doc && docProject === snap.project && activeFile === snap.file && openN === snap.epoch) {
          window.refreshBibAfterSync?.(res.key)
        }
        toast(t('zotero.bibEntryExists', { key: res.key, path: res.bib_path }))
      }
    },
  })
}
window.openZoteroBibImport = openZoteroBibImport
