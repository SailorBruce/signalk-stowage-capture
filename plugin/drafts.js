/*
 * Drafting maintenance tasks from confirmed manuals.
 *
 * Once every document on a review card has been marked "Manual looks right"
 * or "Wrong file", the server downloads the confirmed PDFs from Drive, uploads each
 * to Anthropic's Files API once (the file ID is kept), and asks Claude to read
 * them with citations on. Claude writes one block per task in a fixed format;
 * the citations attached to each block give the page and the sentence the
 * interval came from. Drafts wait in the pending file until the owner approves,
 * edits or rejects them in the app; approving is done by the app, which
 * creates the task in the tracker with the user's own session.
 */
'use strict'

const fsp = require('fs/promises')
const path = require('path')
const crypto = require('crypto')

const UNITS = ['days', 'weeks', 'months', 'years']
const MAX_PDF_FOR_INLINE = 20 * 1024 * 1024

const { NO_TIMINGS } = require('./timings')

function createDrafts ({ dataDir, timings = NO_TIMINGS, drive, anthropic, uploadFile, draftModel, vessel, log, error }) {
  const tmpDir = path.join(dataDir, 'tmp')

  // ctx comes from the app: the tracker's tasks and the inventory, which the
  // server can't read itself (both APIs need the user's admin session).
  async function draft (card, ctx, save) {
    const docs = card.docs.filter(d => d.status === 'confirmed')
    if (!docs.length) throw new Error('No confirmed manual to draft from')
    card.draftState = 'drafting'; card.draftError = null; card.stage = 'Reading the manual'
    if (!card.lastServiced && ctx.purchase_date) card.lastServiced = ctx.purchase_date
    await save()

    try {
      const blocks = []
      for (const d of docs) blocks.push(await documentBlock(d, save))
      card.stage = 'Drafting tasks'
      await save()
      const timer = timings.start('drafting tasks', { model: draftModel(), effort: 'high' })
      let answer
      try { answer = await ask(card, docs, blocks, ctx, timer) } catch (e) { timer.end(false); throw e }
      card.draftMs = timer.end(true).ms || null
      const { text, segments, cutOff } = answer
      const drafts = parse(text, segments, docs, ctx, card)
      // Keep decisions already made; replace only drafts still waiting.
      const kept = (card.drafts || []).filter(x => x.status !== 'pending')
      card.drafts = kept.concat(drafts.filter(n => !kept.some(k => sameTask(k, n))))
      // A cut-off answer is not "no maintenance": say what happened.
      if (cutOff && !drafts.length) throw new Error('Claude\'s answer was cut off before the first task. Try Draft again.')
      card.draftNote = cutOff ? 'Claude\'s answer was cut off, so tasks may be missing. Draft again adds any new ones.' : drafts.length ? null : (noTasksReason(text) || 'Claude found no recurring maintenance in the confirmed manuals.')
      const miss = /MISSING:\s*(.+)/i.exec(text)
      card.missingDoc = miss && !/^none\b/i.test(miss[1].trim()) ? miss[1].trim().replace(/^["']|["']$/g, '').slice(0, 200) : null
      card.draftState = 'ready'
      card.stage = null
    } catch (e) {
      error(`drafting failed for ${card.equipment.name}: ${e.message}`)
      card.draftState = 'error'; card.draftError = e.message; card.stage = null
    }
    await save()
  }

  // A citations-enabled document block for one confirmed manual. The PDF is
  // uploaded to Anthropic once; if that ID has expired or been deleted, upload again.
  async function documentBlock (doc, save) {
    const block = id => ({ type: 'document', source: { type: 'file', file_id: id }, title: `${doc.title} (${doc.type})`, citations: { enabled: true } })
    if (doc.fileId) return block(doc.fileId)
    await fsp.mkdir(tmpDir, { recursive: true })
    const local = path.join(tmpDir, crypto.randomUUID() + '.pdf')
    try {
      await drive.download(doc, local)
      const buf = await fsp.readFile(local)
      try {
        doc.fileId = await uploadFile(buf, safeName(doc.title) + '.pdf')
        await save()
        return block(doc.fileId)
      } catch (e) {
        // Files API unavailable: send the PDF inline if it is small enough.
        if (buf.length > MAX_PDF_FOR_INLINE) throw e
        log(`Files API upload failed (${e.message}); sending ${doc.title} inline`)
        return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') }, title: `${doc.title} (${doc.type})`, citations: { enabled: true } }
      }
    } finally {
      fsp.rm(local, { force: true }).catch(() => {})
    }
  }

  async function ask (card, docs, blocks, ctx, timer) {
    const e = card.equipment
    const mine = ctx.tasks.filter(t => t.equipment_slug === e.slug)
    const declined = (card.drafts || []).filter(d => d.status === 'rejected').map(d => d.name)
    const approved = (card.drafts || []).filter(d => d.status === 'approved').map(d => d.name)
    const prompt = [
      `You are drafting the maintenance schedule for one piece of equipment aboard a cruising boat, for its owner to approve. ${(vessel() || '').trim() ? 'About the boat: ' + vessel().trim() : ''}`,
      `Equipment: ${e.name}${e.brand || e.model ? ` (${[e.brand, e.model].filter(Boolean).join(' ')})` : ''}.`,
      'Read the attached manual(s) and list every recurring maintenance task they give, one task per job.',
      '',
      'Rules:',
      '- Only recurring maintenance with an interval the manual states or clearly implies ("every 6 months", "annually", "before winter storage" = 1 year). Skip installation, one-time setup, troubleshooting and "as needed" repairs.',
      '- One job per task. If the manual gives both a time and an hours interval for the same job, give both; the tracker uses whichever comes first.',
      '- In Why, quote the manual\'s own words for the interval and cite them.',
      '- Parts: only items from the inventory list below, by id, with the quantity used per service. Otherwise "none".',
      '- Similar: the slug of an existing task below that already covers this job, otherwise "none".',
      '- Plain text only: no square brackets, no markdown inside the fields.',
      declined.length ? `- The owner already rejected these; do not propose them again: ${declined.join('; ')}` : '',
      approved.length ? `- Already approved (do not repeat): ${approved.join('; ')}` : '',
      '',
      'Write each task exactly in this form, and nothing else:',
      '### TASK',
      'Name: short task name in the style "Clean inlet strainer"',
      'Every: <number> <days|weeks|months|years>   (or "none" if the manual gives only hours)',
      'Hours: <number>   (or "none")',
      'HoursPath: a Signal K path for an hour meter if Hours is set, following propulsion.<id>.runTime for engines and outboards, electrical.generators.<id>.runTime for generators, otherwise <system>.<id>.runTime (or "none")',
      'Parts: <item id> x <quantity>; ...   (or "none")',
      'Similar: <existing task slug>   (or "none")',
      'Why: the manual\'s interval wording, cited',
      'Description: one to three sentences on how to do it, from the manual',
      '### END',
      '',
      'If the manuals give no recurring maintenance at all, write only: NO TASKS: <one-sentence reason>',
      'Last, on its own line: MISSING: <a document these manuals refer to for maintenance details that is not attached, e.g. "Installation, Operation and Maintenance (IOM) manual">, or MISSING: none',
      '',
      'Existing tasks for this equipment (slug | name | interval):',
      mine.length ? mine.map(t => `${t.slug} | ${t.name} | ${t.interval || ''}`).join('\n') : '(none)',
      '',
      'All other task names in the tracker (slug | name), to spot duplicates:',
      ctx.tasks.filter(t => t.equipment_slug !== e.slug).slice(0, 400).map(t => `${t.slug} | ${t.name}`).join('\n') || '(none)',
      '',
      'Inventory (id | name):',
      ctx.items.slice(0, 1000).map(i => `${i.id} | ${i.name}`).join('\n') || '(empty)'
    ].filter(x => x !== '').join('\n')

    const data = await anthropic({
      model: draftModel(),
      max_tokens: 20000, // includes thinking
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: blocks.concat({ type: 'text', text: prompt }) }]
    })
    timer.add(data.usage)
    if (data.stop_reason === 'refusal') throw new Error('Claude declined to draft from these manuals')
    const cutOff = data.stop_reason === 'max_tokens'
    if (cutOff) log('drafting answer reached its length limit; later tasks may be missing')
    // Rebuild the full text, remembering where each block's citations fall.
    let text = ''
    const segments = []
    for (const b of data.content || []) {
      if (b.type !== 'text') continue
      segments.push({ start: text.length, end: text.length + b.text.length, citations: b.citations || [] })
      text += b.text
    }
    return { text, segments, cutOff }
  }

  function parse (text, segments, docs, ctx, card) {
    const items = new Map(ctx.items.map(i => [String(i.id), i.name]))
    const tasks = new Map(ctx.tasks.map(t => [t.slug, t.name]))
    const out = []
    const re = /### TASK([\s\S]*?)### END/g
    let m
    while ((m = re.exec(text))) {
      const body = m[1]
      const start = m.index; const end = m.index + m[0].length
      const field = k => { const f = new RegExp(`^\\s*${k}:\\s*(.*)$`, 'mi').exec(body); return f ? f[1].trim() : '' }
      const none = v => !v || /^none\b/i.test(v)
      const name = field('Name').replace(/[[\]]/g, '').slice(0, 120)
      if (!name) continue
      let every = null
      const ev = /^(\d+(?:\.\d+)?)\s*(day|week|month|year)s?\b/i.exec(field('Every'))
      if (ev) every = { value: Math.max(1, Math.round(Number(ev[1]))), unit: ev[2].toLowerCase() + 's' }
      if (every && !UNITS.includes(every.unit)) every = null
      const h = /^(\d+(?:\.\d+)?)/.exec(field('Hours'))
      const hours = h ? Math.round(Number(h[1])) : null
      const hoursPath = none(field('HoursPath')) ? null : field('HoursPath').replace(/[^\w.]/g, '').slice(0, 80) || null
      const parts = none(field('Parts')) ? [] : field('Parts').split(/;|,(?=\s*\S+\s*x)/).map(p => {
        const pm = /^\s*([^\s]+)\s*x\s*(\d+(?:\.\d+)?)/i.exec(p)
        return pm && items.has(pm[1]) ? { item_id: pm[1], item_name: items.get(pm[1]), qty_per_service: Number(pm[2]) } : null
      }).filter(Boolean)
      const sim = field('Similar')
      const similar = !none(sim) && tasks.has(sim) ? { slug: sim, name: tasks.get(sim) } : null
      // Citations from the text blocks inside this task.
      const cites = segments.filter(s => s.start < end && s.end > start).flatMap(s => s.citations)
      const c = cites.find(x => x.type === 'page_location') || cites[0]
      const doc = c && Number.isInteger(c.document_index) ? docs[c.document_index] : (docs.length === 1 ? docs[0] : null)
      const d = {
        id: crypto.randomUUID(),
        name,
        every,
        hours,
        hoursPath: hours ? hoursPath : null,
        needsCalendar: !every,
        parts,
        similar,
        why: field('Why').replace(/[[\]]/g, '').slice(0, 300),
        description: field('Description').replace(/[[\]]/g, '').slice(0, 600),
        docId: doc ? doc.id : null,
        docTitle: doc ? doc.title : null,
        page: c && c.start_page_number ? c.start_page_number : null,
        quote: c && c.cited_text ? String(c.cited_text).replace(/\s+/g, ' ').trim().slice(0, 300) : null,
        status: 'pending'
      }
      d.fullDescription = taskDescription(d)
      out.push(d)
    }
    return out
  }

  function noTasksReason (text) {
    const m = /NO TASKS:\s*(.+)/i.exec(text || '')
    return m ? m[1].trim().slice(0, 300) : null
  }

  return { draft, parse }
}

function sameTask (a, b) { return a.name.trim().toLowerCase() === b.name.trim().toLowerCase() }
function safeName (s) { return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').slice(0, 100) }

// The task description written to the tracker: source first (as the existing
// tasks do), then how to do it, then any hours note.
function taskDescription (d) {
  const src = ['Source: manual.', d.docTitle ? `${d.docTitle}${d.page ? `, p. ${d.page}` : ''}.` : '', d.quote ? `"${d.quote}"` : ''].filter(Boolean).join(' ')
  const hours = d.hours ? `Manual interval: every ${d.hours} h. To track by hours, add a meter to sk-hours.mjs${d.hoursPath ? ` with path ${d.hoursPath}` : ''} and set the task's runtime path in the tracker.` : ''
  return [src, d.description, hours].filter(Boolean).join('\n\n').replace(/[[\]]/g, '')
}

module.exports = { createDrafts, taskDescription, UNITS }
