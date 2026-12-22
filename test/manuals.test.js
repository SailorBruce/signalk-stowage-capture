'use strict'
// Filing manuals in the Drive staging folder (plugin/manuals.js), with an
// in-memory stand-in for Google Drive.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { tmpDir } = require('./helpers')
const { createManuals, lastJsonObject } = require('../plugin/manuals.js')

const PDF = Buffer.from('%PDF-1.7\n% test\n').toString('base64')

/** Files live in a Map keyed by their path in the staging folder. */
function fakeDrive () {
  const files = new Map()
  let n = 0
  return {
    files,
    connected: () => true,
    exists: async rel => files.has(rel),
    upload: async (local, rel) => {
      const id = 'id-' + (++n)
      files.set(rel, { id, bytes: fs.readFileSync(local) })
      return { id, remotePath: rel, link: 'https://drive.google.com/file/d/' + id }
    },
    move: async (from, to) => {
      if (!files.has(from)) throw new Error('not found: ' + from)
      files.set(to, files.get(from)); files.delete(from) // same ID, like a Drive move
    },
    trash: async rel => { files.delete(rel) },
    download: async () => { throw new Error('not used') }
  }
}

function seed (dir, cards) {
  fs.writeFileSync(path.join(dir, 'pending-equipment.json'), JSON.stringify({ version: 1, cards }))
}

function make (t, cards = []) {
  const dir = tmpDir(t)
  seed(dir, cards)
  const drive = fakeDrive()
  const manuals = createManuals({
    dataDir: dir, drive, anthropic: null, drafts: null,
    searchModel: () => 'claude-opus-5-6', maxDocs: () => 4, maxSearches: () => 5, vessel: () => '',
    log: () => {}, error: m => { throw new Error(m) }
  })
  return { manuals, drive, dir }
}

const card = (over = {}) => ({
  id: 'c1', state: 'nothing', folder: null, docs: [], drafts: [], rejected: [],
  equipment: { slug: 'label-printer', name: 'Label printer', brand: 'Brother', model: 'PT-P900Wc' },
  created: '2026-12-01T00:00:00Z', updated: '2026-12-01T00:00:00Z', ...over
})

test('the first manual is filed loose, named for the equipment', async (t) => {
  const { manuals, drive } = make(t, [card()])
  await manuals.addPdf(manuals.get('c1'), { pdf: PDF, type: "owner's manual", title: 'User guide' })
  const c = manuals.get('c1')
  assert.equal(c.docs.length, 1)
  assert.equal(c.docs[0].remotePath, "Brother PT-P900Wc - Owner's manual.pdf")
  assert.equal(c.state, 'check')
  assert.ok(drive.files.has("Brother PT-P900Wc - Owner's manual.pdf"))
})

test('a second manual moves the first into a folder named for the equipment', async (t) => {
  const { manuals, drive } = make(t, [card()])
  await manuals.addPdf(manuals.get('c1'), { pdf: PDF, type: "owner's manual" })
  const firstId = manuals.get('c1').docs[0].driveId
  await manuals.addPdf(manuals.get('c1'), { pdf: PDF, type: 'specifications' })
  const c = manuals.get('c1')
  assert.equal(c.folder, 'Brother PT-P900Wc')
  assert.deepEqual([...drive.files.keys()].sort(), [
    "Brother PT-P900Wc/Brother PT-P900Wc - Owner's manual.pdf",
    'Brother PT-P900Wc/Brother PT-P900Wc - Specifications.pdf'
  ])
  assert.ok(c.docs.every(d => d.remotePath.startsWith('Brother PT-P900Wc/')))
  assert.equal(c.docs[0].driveId, firstId, 'the moved file keeps its Drive ID')
})

test('a name already taken gets a number', async (t) => {
  const { manuals, drive } = make(t, [card()])
  drive.files.set("Brother PT-P900Wc - Owner's manual.pdf", { id: 'other' })
  await manuals.addPdf(manuals.get('c1'), { pdf: PDF, type: "owner's manual" })
  assert.equal(manuals.get('c1').docs[0].remotePath, "Brother PT-P900Wc - Owner's manual (2).pdf")
})

test('characters Drive or downloads would choke on are replaced', async (t) => {
  const { manuals } = make(t, [card({ equipment: { slug: 'x', name: 'X', brand: 'A/B', model: 'C:D*' } })])
  await manuals.addPdf(manuals.get('c1'), { pdf: PDF, type: 'other' })
  assert.equal(manuals.get('c1').docs[0].remotePath, 'A-B C-D- - Document.pdf')
})

test('a file that is not a PDF is refused', async (t) => {
  const { manuals, drive } = make(t, [card()])
  await assert.rejects(
    manuals.addPdf(manuals.get('c1'), { pdf: Buffer.from('<html>login</html>').toString('base64'), type: 'other' }),
    e => e.status === 400
  )
  assert.equal(drive.files.size, 0)
})

test('cards survive a restart', async (t) => {
  const { manuals, dir } = make(t, [card()])
  await manuals.addPdf(manuals.get('c1'), { pdf: PDF, type: 'other' })
  const again = createManuals({
    dataDir: dir, drive: fakeDrive(), anthropic: null, drafts: null,
    searchModel: () => '', maxDocs: () => 4, maxSearches: () => 5, vessel: () => '', log: () => {}, error: () => {}
  })
  assert.equal(again.get('c1').docs.length, 1)
})

test('lastJsonObject finds the last complete JSON object in a reply', () => {
  assert.deepEqual(lastJsonObject('Searching… {"a":1} then {"documents":[],"notes":"none"}'), { documents: [], notes: 'none' })
  assert.equal(lastJsonObject('no json here'), null)
})

test('the hour meter keeps its path and hours, and drops bad values', async (t) => {
  const { manuals } = make(t, [card()])
  const c = manuals.get('c1')
  await manuals.setMeter(c, { path: 'propulsion.main.runTime' })
  await manuals.setMeter(c, { hours: 1100.5 })
  assert.deepEqual(manuals.get('c1').meter, { path: 'propulsion.main.runTime', hours: 1100.5 })
  await manuals.setMeter(c, { hours: -1 })
  assert.equal(c.meter.hours, null)
  await manuals.setMeter(c, { path: '<script>' })
  assert.equal(c.meter.path, '', 'none')
})

test('approving records the intervals as edited, including hours only', async (t) => {
  const draft = { id: 'd1', name: 'Change oil', every: { value: 1, unit: 'years' }, hours: 250, status: 'pending' }
  const { manuals } = make(t, [card({ drafts: [draft, { ...draft, id: 'd2' }] })])
  const c = manuals.get('c1')
  await manuals.draftApproved(c, c.drafts[0], { taskSlug: 'a', every: null, hours: 300 })
  assert.equal(c.drafts[0].every, null)
  assert.equal(c.drafts[0].hours, 300)
  await manuals.draftApproved(c, c.drafts[1], { taskSlug: 'b' })
  assert.deepEqual([c.drafts[1].every, c.drafts[1].hours], [{ value: 1, unit: 'years' }, 250], 'unchanged without edits')
})

test('cards saved by earlier versions get tidied titles and notes', (t) => {
  const notes = ('No installation manual was found. '.repeat(30)).slice(0, 600)
  const doc = (title, publisher) => ({ id: title, title, publisher, status: 'confirmed' })
  const { manuals } = make(t, [card({ notes, docs: [doc('Yanmar 4JH3-Service Manualpdf', 'Added by you'), doc('Guide to pdf', 'Yanmar')] })])
  const c = manuals.get('c1')
  assert.match(c.notes, /found\.$/)
  assert.deepEqual(c.docs.map(d => d.title), ['Yanmar 4JH3-Service Manual', 'Guide to pdf'], "only the owner's own files")
})
