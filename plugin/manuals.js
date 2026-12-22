/*
 * Manual search and the pending file.
 *
 * One "card" per piece of equipment: Claude searches the web for its manuals,
 * the server downloads each candidate itself, keeps only real PDFs, and files them
 * in the Drive staging folder. The owner then marks each document "Manual looks
 * right" or "Wrong file" (which moves the server's copy to the Drive trash).
 * When every document is decided and at least one is confirmed, drafting
 * starts (see drafts.js); the drafts wait on the card for approval.
 *
 * Cards live in pending-equipment.json in the plugin's data folder, written to
 * a temporary file and renamed so a crash can't leave it half-written.
 */
'use strict'

const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const crypto = require('crypto')

const DOC_TYPES = ['owner\'s manual', 'operator\'s manual', 'installation manual', 'service manual', 'parts list', 'specifications', 'other']
const MAX_PDF_BYTES = 150 * 1024 * 1024
const KEEP_DAYS = 30

const { NO_TIMINGS } = require('./timings')
const { clip, pdfTitle } = require('./text')

function createManuals ({ dataDir, drive, anthropic, drafts, timings = NO_TIMINGS, searchModel, maxDocs, maxSearches, vessel, log, error }) {
  const file = path.join(dataDir, 'pending-equipment.json')
  const tmpDir = path.join(dataDir, 'tmp')
  let cards = load()
  let saving = Promise.resolve()

  function load () {
    let list = []
    try { list = JSON.parse(fs.readFileSync(file, 'utf8')).cards || [] } catch (_) {}
    // A search that was running when Signal K stopped won't finish by itself.
    list.forEach(c => {
      if (c.state === 'searching') { c.state = 'error'; c.error = 'The search was interrupted (Signal K restarted). Search again.' }
      if (c.draftState === 'drafting') { c.draftState = 'error'; c.draftError = 'Drafting was interrupted (Signal K restarted). Draft again.'; settle(c) }
    })
    // Before 0.4.0-beta.8, notes stopped dead at 600 characters and a PDF you
    // added could keep "pdf" on the end of its title.
    list.forEach(c => {
      if (c.notes && c.notes.length === 600) c.notes = clip(c.notes, 599)
      for (const d of c.docs || []) if (d.publisher === 'Added by you') d.title = pdfTitle(d.title)
    })
    const cutoff = Date.now() - KEEP_DAYS * 86400000
    return list.filter(c => !(c.state === 'done' && Date.parse(c.updated) < cutoff))
  }

  function save () {
    const run = async () => {
      await fsp.mkdir(dataDir, { recursive: true })
      const tmp = file + '.tmp'
      await fsp.writeFile(tmp, JSON.stringify({ version: 1, cards }, null, 2), { mode: 0o600 })
      await fsp.rename(tmp, file)
    }
    saving = saving.then(run, run)
    return saving
  }

  function touch (card) { card.updated = new Date().toISOString(); return save() }

  function list () { return cards }
  function get (id) { return cards.find(c => c.id === id) }

  // Where a card stands: documents to check, drafting, tasks to review, or done.
  function settle (card) {
    if (card.state === 'searching') return
    if (card.docs.some(d => d.status === 'staged')) { card.state = 'check'; return }
    if (card.draftState === 'drafting') { card.state = 'drafting'; return }
    if ((card.drafts || []).some(d => d.status === 'pending')) { card.state = 'tasks'; return }
    if (card.draftState === 'error') { card.state = 'error'; card.error = card.draftError; return }
    if (card.docs.length) card.state = 'done'
  }
  function readyToDraft (card) {
    return card.draftState !== 'drafting' && !card.docs.some(d => d.status === 'staged') && card.docs.some(d => d.status === 'confirmed')
  }
  function startDraft (card, ctx) {
    if (!readyToDraft(card)) return false
    card.error = null
    card.draftState = 'drafting'; settle(card); touch(card)
    drafts.draft(card, ctx, () => { settle(card); return touch(card) })
      .catch(e => { card.draftState = 'error'; card.draftError = e.message; settle(card); touch(card) })
    return true
  }

  function start (equipment) {
    const card = {
      id: crypto.randomUUID(),
      equipment: {
        slug: equipment.slug,
        name: equipment.name,
        brand: equipment.brand || null,
        model: equipment.model || null,
        serial_number: equipment.serial_number || null
      },
      state: 'searching',
      stage: 'Searching the web',
      docs: [],
      rejected: [],
      notes: null,
      error: null,
      folder: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString()
    }
    cards.unshift(card)
    save()
    run(card).catch(e => {
      error(`manual search failed for ${card.equipment.name}: ${e.message}`)
      card.state = 'error'; card.error = e.message; touch(card)
    })
    return card
  }

  // Search again, keeping the card's documents and drafts. The hint (what to
  // look for) and the documents already found go into the prompt.
  function retry (card, hint) {
    card.searchHint = String(hint || '').trim().slice(0, 500) || null
    card.state = 'searching'; card.stage = 'Searching the web'; card.error = null
    touch(card)
    run(card).catch(e => { card.state = 'error'; card.error = e.message; touch(card) })
  }

  // After a search: back to whatever the card's documents and drafts say.
  function finishSearch (card, foundNothing) {
    card.stage = null
    card.state = null
    settle(card)
    if (!card.state) card.state = card.docs.length ? 'done' : 'nothing'
    card.lastSearchFound = foundNothing ? 0 : (card.lastSearchFound || 0)
  }

  async function run (card) {
    if (!drive.connected()) throw new Error('Google Drive is not connected. Connect it from the Review screen, then search again.')
    const t0 = Date.now()
    const timer = timings.start('finding manuals', { model: searchModel(), effort: 'high' })
    let found
    try { found = await search(card, timer) } catch (e) { timer.end(false); throw e }
    timer.end(true)
    card.searchMs = Date.now() - t0
    card.notes = found.notes
    card.stage = 'Downloading'
    await touch(card)
    await fsp.mkdir(tmpDir, { recursive: true })

    const already = new Set(card.docs.map(d => d.url))
    const kept = []
    for (const cand of found.documents) {
      if (kept.length >= maxDocs()) break
      if (already.has(cand.url)) continue
      try {
        const local = await download(cand.url)
        kept.push(Object.assign({}, cand, local))
      } catch (e) {
        card.rejected.push({ title: cand.title, url: cand.url, reason: e.message })
      }
    }
    if (!kept.length) {
      card.lastSearchFound = 0
      finishSearch(card, true)
      await touch(card)
      return
    }

    card.stage = 'Filing in Google Drive'
    await touch(card)
    // One document is filed loose; two or more share a folder named for the
    // equipment. A loose document moves into the folder when a second arrives.
    const base = baseName(card.equipment)
    await placeFor(card, kept.length)
    for (const k of kept) {
      try {
        const rel = await freeName(card.folder, `${base} - ${title(k.type)}`)
        const up = await drive.upload(k.tmp, rel)
        card.docs.push({
          id: crypto.randomUUID(),
          title: k.title,
          type: k.type,
          publisher: k.publisher,
          manufacturer: !!k.is_manufacturer,
          fits: k.fits_reason,
          url: k.url,
          bytes: k.bytes,
          pages: null,
          remotePath: up.remotePath,
          driveId: up.id,
          link: up.link,
          status: 'staged',
          added: new Date().toISOString()
        })
      } catch (e) {
        card.rejected.push({ title: k.title, url: k.url, reason: e.message })
      } finally {
        fsp.rm(k.tmp, { force: true }).catch(() => {})
      }
    }
    card.lastSearchFound = kept.length
    finishSearch(card, false)
    await touch(card)
  }

  // ----- the web search -----

  async function search (card, timer) {
    const e = card.equipment
    const prompt = [
      'Find the manufacturer\'s documentation for this piece of equipment aboard a cruising boat, as downloadable PDF files.',
      (vessel() || '').trim() ? `About the boat: ${vessel().trim()}` : '',
      `Equipment: ${e.name}`,
      e.brand ? `Brand: ${e.brand}` : '',
      e.model ? `Model: ${e.model}` : '',
      e.serial_number ? `Serial number: ${e.serial_number}` : '',
      '',
      'Wanted, in this order: owner\'s or operator\'s manual (with the maintenance schedule), installation manual, service manual, parts list.',
      'Prefer the manufacturer\'s own site. Only include a document that is for this exact model or a model range that clearly includes it.',
      'Only include direct links to PDF files (the URL itself should return the PDF), not product pages.',
      `At most ${maxDocs()} documents, best first. If there are none, return an empty list and say why in notes.`,
      'Keep notes to three short sentences: what is missing, and anything the owner should check.',
      card.docs.length ? 'Already found, so do not return these again (look for other documents):\n' +
        card.docs.map(d => `- ${d.title} (${d.type})${d.url ? ' ' + d.url : ''}`).join('\n') : '',
      card.searchHint ? `The owner asks you to look for: "${card.searchHint}"` : '',
      card.draftNote ? `When drafting from the documents found so far, Claude noted: "${card.draftNote}"` : '',
      card.missingDoc ? `The documents found so far refer to this, which is still missing: "${card.missingDoc}"` : '',
      card.notes ? `Notes from the earlier search: "${card.notes}"` : '',
      '',
      'Finish with one JSON object and nothing after it, in this form:',
      '{"documents": [{"title": "...", "type": "one of: ' + DOC_TYPES.join(', ') + '", "url": "https://...pdf", "publisher": "...", "is_manufacturer": true, "fits_reason": "why it is for this model"}], "notes": "..."}'
    ].filter(Boolean).join('\n')

    const messages = [{ role: 'user', content: prompt }]
    let data
    // A server-side tool loop can pause; send it back to continue.
    for (let turn = 0; turn < 4; turn++) {
      data = await anthropic({
        model: searchModel(),
        max_tokens: 16000,
        output_config: { effort: 'high' },
        messages,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxSearches() }]
      })
      timer.add(data.usage)
      if (data.stop_reason !== 'pause_turn') break
      messages.push({ role: 'assistant', content: data.content })
    }
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    const obj = lastJsonObject(text)
    if (!obj) {
      error(`manual search: no JSON answer (stop_reason=${data.stop_reason}); reply ends: ${JSON.stringify(text.slice(-300))}`)
      throw new Error('Claude did not return a list of manuals. Search again.')
    }
    const docs = (Array.isArray(obj.documents) ? obj.documents : [])
      .filter(d => d && /^https?:\/\//i.test(String(d.url || '')))
      .map(d => ({
        title: String(d.title || 'Manual').slice(0, 200),
        type: DOC_TYPES.includes(String(d.type).toLowerCase()) ? String(d.type).toLowerCase() : 'other',
        url: String(d.url),
        publisher: d.publisher ? String(d.publisher).slice(0, 100) : null,
        is_manufacturer: !!d.is_manufacturer,
        fits_reason: d.fits_reason ? clip(d.fits_reason, 300) : null
      }))
    return { documents: docs, notes: obj.notes ? clip(obj.notes, 1000) : null }
  }

  // ----- downloads -----

  // Keep a candidate only if it really is a PDF: the first bytes must be
  // "%PDF". Login pages, product pages and error pages are HTML and fail this.
  async function download (url) {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120000), headers: { 'user-agent': 'Mozilla/5.0 (signalk-stowage-capture)' } })
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') || 0)
    if (len > MAX_PDF_BYTES) throw new Error(`too large (${Math.round(len / 1048576)} MB)`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_PDF_BYTES) throw new Error(`too large (${Math.round(buf.length / 1048576)} MB)`)
    if (buf.subarray(0, 1024).indexOf('%PDF') < 0) {
      const head = buf.subarray(0, 200).toString('utf8').toLowerCase()
      throw new Error(head.includes('<html') || head.includes('<!doctype') ? 'not a PDF (a web page, possibly a login or product page)' : 'not a PDF')
    }
    const tmp = path.join(tmpDir, crypto.randomUUID() + '.pdf')
    await fsp.writeFile(tmp, buf, { mode: 0o600 })
    return { tmp, bytes: buf.length }
  }

  // ----- actions from the Review screen -----

  // Deciding the last document starts drafting automatically when ctx (the
  // tracker's tasks and the inventory, from the app) is given.
  async function confirmDoc (card, doc, ctx) {
    doc.status = 'confirmed'; doc.decided = new Date().toISOString()
    settle(card); await touch(card)
    if (ctx) startDraft(card, ctx)
  }

  async function rejectDoc (card, doc, ctx) {
    if (doc.remotePath) {
      try { await drive.trash(doc.remotePath) } catch (e) {
        // Already moved or deleted in Drive: nothing left to trash.
        if (!/not found|doesn't exist|directory not found|object not found/i.test(e.message)) throw e
      }
    }
    doc.status = 'rejected'; doc.decided = new Date().toISOString()
    settle(card); await touch(card)
    if (ctx) startDraft(card, ctx)
  }

  // ----- draft decisions (the app creates the task in the tracker first) -----

  async function draftApproved (card, d, { taskSlug, name, every, hours, description }) {
    d.status = 'approved'; d.taskSlug = taskSlug || null; d.decided = new Date().toISOString()
    if (name) d.name = name
    if (every !== undefined) d.every = every // null: hours only
    if (hours !== undefined) d.hours = hours
    if (description) d.fullDescription = description
    settle(card); await touch(card)
  }
  async function draftRejected (card, d) {
    d.status = 'rejected'; d.decided = new Date().toISOString()
    settle(card); await touch(card)
  }
  async function setLastServiced (card, date) {
    card.lastServiced = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : null
    await touch(card)
  }

  // The equipment's hour meter: which Signal K path counts its hours ('' for
  // none yet; absent until chosen) and what it read at the last service.
  async function setMeter (card, { path: p, hours }) {
    const meter = { ...card.meter }
    if (p !== undefined) meter.path = typeof p === 'string' && /^[\w.:-]{1,200}$/.test(p) ? p : ''
    if (hours !== undefined) meter.hours = typeof hours === 'number' && Number.isFinite(hours) && hours >= 0 ? hours : null
    card.meter = meter
    await touch(card)
  }

  // A PDF the owner adds (from the phone), filed the same way.
  async function addPdf (card, { pdf, type, title: t }) {
    const buf = Buffer.from(String(pdf).replace(/^data:[^,]*,/, ''), 'base64')
    if (buf.subarray(0, 1024).indexOf('%PDF') < 0) throw Object.assign(new Error('That file is not a PDF'), { status: 400 })
    await fsp.mkdir(tmpDir, { recursive: true })
    const tmp = path.join(tmpDir, crypto.randomUUID() + '.pdf')
    await fsp.writeFile(tmp, buf, { mode: 0o600 })
    try {
      const docType = DOC_TYPES.includes(type) ? type : 'other'
      const base = baseName(card.equipment)
      await placeFor(card, 1)
      const rel = await freeName(card.folder, `${base} - ${title(docType)}`)
      const up = await drive.upload(tmp, rel)
      card.docs.push({
        id: crypto.randomUUID(),
        title: pdfTitle(t).slice(0, 200) || title(docType),
        type: docType,
        publisher: 'Added by you',
        manufacturer: false,
        fits: null,
        url: null,
        bytes: buf.length,
        remotePath: up.remotePath,
        driveId: up.id,
        link: up.link,
        status: 'staged',
        added: new Date().toISOString()
      })
      if (card.state !== 'searching') card.state = 'check'
      await touch(card)
    } finally {
      fsp.rm(tmp, { force: true }).catch(() => {})
    }
  }

  async function dismiss (card) {
    cards = cards.filter(c => c !== card)
    await save()
  }

  // ----- folders -----

  function liveDocs (card) { return card.docs.filter(d => d.status !== 'rejected') }

  // Decide where `adding` more documents go, moving loose ones into the
  // equipment's folder when the card is about to hold two or more.
  async function placeFor (card, adding) {
    const total = liveDocs(card).length + adding
    if (card.folder === null || card.folder === undefined) { card.folder = total > 1 ? baseName(card.equipment) : ''; return }
    if (card.folder === '' && total > 1) await consolidate(card)
  }

  // Move the card's loose documents into a folder named for the equipment.
  // A file the owner has already moved out of staging is left alone.
  async function consolidate (card) {
    const base = baseName(card.equipment)
    card.folder = base
    for (const d of liveDocs(card)) {
      if (!d.remotePath || d.remotePath.includes('/')) continue
      try {
        if (!(await drive.exists(d.remotePath))) continue
        const rel = await freeName(base, d.remotePath.replace(/\.pdf$/i, ''))
        await drive.move(d.remotePath, rel)
        log(`Moved ${d.remotePath} into ${rel}`)
        d.remotePath = rel
      } catch (e) { error(`Could not move ${d.remotePath} into the ${base} folder: ${e.message}`) }
    }
    await touch(card)
  }

  // Cards filed before this existed may hold two loose documents: tidy them
  // once Drive is available.
  setTimeout(async () => {
    try {
      if (!drive.connected()) return
      for (const c of cards) {
        if (c.state !== 'searching' && c.folder === '' && liveDocs(c).length > 1) await consolidate(c)
      }
    } catch (e) { error('Tidying manual folders failed: ' + e.message) }
  }, 10000).unref()

  // ----- names -----

  async function freeName (folder, stem) {
    const clean = safe(stem)
    for (let n = 1; n < 50; n++) {
      const name = n === 1 ? `${clean}.pdf` : `${clean} (${n}).pdf`
      const rel = folder ? `${safe(folder)}/${name}` : name
      if (!(await drive.exists(rel))) return rel
    }
    return (folder ? `${safe(folder)}/` : '') + `${clean} ${Date.now()}.pdf`
  }

  return { list, get, start, retry, confirmDoc, rejectDoc, addPdf, dismiss, startDraft, readyToDraft, draftApproved, draftRejected, setLastServiced, setMeter, settle, DOC_TYPES }
}

function baseName (e) {
  return [e.brand, e.model].filter(Boolean).join(' ') || e.name || 'Equipment'
}
function title (type) {
  const t = String(type || 'other')
  return t === 'other' ? 'Document' : t.charAt(0).toUpperCase() + t.slice(1)
}
// Drive accepts almost anything, but keep names safe for downloads and rclone.
function safe (s) {
  return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120)
}

// The last JSON object in a reply (the search may write prose and cite sources first).
function lastJsonObject (text) {
  if (!text) return null
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map(m => m[1])
  for (const c of fenced.reverse()) { try { const o = JSON.parse(c); if (o && typeof o === 'object') return o } catch (_) {} }
  let end = text.lastIndexOf('}')
  while (end > 0) {
    let depth = 0
    for (let i = end; i >= 0; i--) {
      if (text[i] === '}') depth++
      else if (text[i] === '{' && --depth === 0) {
        try { const o = JSON.parse(text.slice(i, end + 1)); if (o && typeof o === 'object' && !Array.isArray(o)) return o } catch (_) {}
        break
      }
    }
    end = text.lastIndexOf('}', end - 1)
  }
  return null
}

module.exports = { createManuals, lastJsonObject }
