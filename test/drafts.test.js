'use strict'
// Turning Claude's drafting reply into maintenance task drafts
// (plugin/drafts.js): fields, intervals, parts, look-alikes and citations.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { tmpDir } = require('./helpers')
const { createDrafts, taskDescription } = require('../plugin/drafts.js')

const ctx = {
  items: [{ id: '42', name: 'Raw water impeller' }],
  tasks: [{ slug: 'replace-impeller', name: 'Replace impeller' }],
  hour_paths: ['propulsion.main.runTime']
}
const docs = [{ id: 'doc-a', title: 'Owner manual' }, { id: 'doc-b', title: 'Service manual' }]

const TEXT = [
  'Here are the tasks.',
  '### TASK',
  'Name: Replace [raw water] impeller',
  'Every: 1 year',
  'Hours: 500',
  'HoursPath: propulsion.main.runTime',
  'Parts: 42 x 1; 99 x 2',
  'Similar: replace-impeller',
  'Why: Impellers harden with age.',
  'Description: Close the seacock, remove the cover and fit the new impeller.',
  '### END',
  '### TASK',
  'Name: Check belt tension',
  'Every: none',
  'Hours: none',
  'HoursPath: none',
  'Parts: none',
  'Similar: none',
  'Why: Belts stretch.',
  'Description: Press midway; about 10 mm of deflection.',
  '### END'
].join('\n')

function segmentsFor (text) {
  // One citation inside each task, the second pointing at the second document.
  const first = text.indexOf('Every: 1 year')
  const second = text.indexOf('Every: none')
  return [
    { start: first, end: first + 10, citations: [{ type: 'page_location', document_index: 0, start_page_number: 37, cited_text: 'Replace the impeller   every year.' }] },
    { start: second, end: second + 5, citations: [{ type: 'page_location', document_index: 1, start_page_number: 12, cited_text: 'Check belt tension.' }] }
  ]
}

function drafter (t) {
  return createDrafts({ dataDir: tmpDir(t), drive: null, anthropic: null, uploadFile: null, draftModel: () => 'claude-opus-5-6', vessel: () => '', log: () => {}, error: () => {} })
}

test('parses each task block into a draft', (t) => {
  const out = drafter(t).parse(TEXT, segmentsFor(TEXT), docs, ctx, {})
  assert.equal(out.length, 2)
  const [a, b] = out
  assert.equal(a.name, 'Replace raw water impeller', 'square brackets are removed')
  assert.deepEqual(a.every, { value: 1, unit: 'years' })
  assert.equal(a.hours, 500)
  assert.equal(a.hoursPath, 'propulsion.main.runTime')
  assert.deepEqual(a.parts, [{ item_id: '42', item_name: 'Raw water impeller', qty_per_service: 1 }], 'unknown part 99 dropped')
  assert.deepEqual(a.similar, { slug: 'replace-impeller', name: 'Replace impeller' })
  assert.equal(a.status, 'pending')
  assert.equal(b.every, null)
  assert.equal(b.hours, null)
  assert.deepEqual(b.parts, [])
  assert.equal(b.similar, null)
})

test('each draft cites its own document, page and quote', (t) => {
  const [a, b] = drafter(t).parse(TEXT, segmentsFor(TEXT), docs, ctx, {})
  assert.equal(a.docId, 'doc-a'); assert.equal(a.page, 37)
  assert.equal(a.quote, 'Replace the impeller every year.', 'whitespace collapsed')
  assert.equal(b.docId, 'doc-b'); assert.equal(b.page, 12)
})

test('the task description starts with its source and has no square brackets', (t) => {
  const [a] = drafter(t).parse(TEXT, segmentsFor(TEXT), docs, ctx, {})
  const d = taskDescription(a)
  assert.match(d, /^Source: manual\. Owner manual, p\. 37\. "Replace the impeller every year\."/)
  assert.match(d, /Close the seacock/)
  assert.match(d, /every 500 running hours/)
  assert.ok(!/sk-hours|runTime/.test(d), 'no boat-specific setup steps')
  assert.ok(!/[[\]]/.test(d))
})

test('an hour meter the boat does not have is dropped, but the hours are kept', (t) => {
  for (const c of [{ ...ctx, hour_paths: ['propulsion.port.runTime'] }, { ...ctx, hour_paths: undefined }]) {
    const [a] = drafter(t).parse(TEXT, segmentsFor(TEXT), docs, c, {})
    assert.equal(a.hours, 500)
    assert.equal(a.hoursPath, null)
  }
})

test('a reply with no task blocks gives no drafts', (t) => {
  assert.deepEqual(drafter(t).parse('NO TASKS: the manual has no maintenance schedule', [], docs, ctx, {}), [])
})

test('a block without a name is skipped', (t) => {
  const out = drafter(t).parse('### TASK\nEvery: 1 month\n### END', [], docs, ctx, {})
  assert.deepEqual(out, [])
})
