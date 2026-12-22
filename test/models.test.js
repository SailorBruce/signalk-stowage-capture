'use strict'
// The two model settings: carrying over settings saved when there were four,
// and what each kind of request asks Anthropic for.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { tmpDir, fakeApp, fakeRouter, call, stubFetch, jpegUri, loadPlugin } = require('./helpers')
const createPlugin = require('../plugin/index.js')
const { createDrafts } = require('../plugin/drafts.js')

async function startWith (t, opts) {
  const app = fakeApp(tmpDir(t))
  const saved = []
  app.savePluginOptions = (o, cb) => { saved.push(o); cb() }
  const plugin = createPlugin(app)
  plugin.start(opts)
  t.after(() => plugin.stop())
  const router = fakeRouter()
  plugin.registerWithRouter(router)
  const { body } = await call(router, 'GET', '/status')
  return { saved, quick: body.model, careful: body.equipmentModel }
}

test('old settings with the old defaults move to the new careful model, once', async (t) => {
  const old = { anthropicApiKey: 'k', model: 'claude-haiku-5-5', equipmentModel: 'claude-opus-5-5', draftModel: 'claude-opus-5-5', searchModel: 'claude-sonnet-5-5', vesselContext: 'sloop' }
  const r = await startWith(t, old)
  assert.equal(r.quick, 'claude-haiku-5-5')
  assert.equal(r.careful, 'claude-opus-5-6')
  assert.deepEqual(r.saved, [{ anthropicApiKey: 'k', model: 'claude-haiku-5-5', equipmentModel: 'claude-opus-5-6', vesselContext: 'sloop' }])
  const again = await startWith(t, r.saved[0])
  assert.equal(again.saved.length, 0, 'nothing left to update')
})

test('a model someone chose is kept', async (t) => {
  assert.equal((await startWith(t, { equipmentModel: 'my-model', draftModel: 'claude-opus-5-5' })).careful, 'my-model')
  assert.equal((await startWith(t, { equipmentModel: 'claude-opus-5-5', draftModel: 'my-model' })).careful, 'my-model')
  // Typed in after the update: the old default is a choice like any other.
  const r = await startWith(t, { equipmentModel: 'claude-opus-5-5' })
  assert.equal(r.careful, 'claude-opus-5-5')
  assert.equal(r.saved.length, 0)
})

const plate = { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify({ plate_text: 'S/N 123', serial_number: '123', serial_status: 'read' }) }] }

test('nameplate close-ups use the careful model, and thinking blocks are skipped', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'k' })
  const calls = stubFetch(t, () => ({ body: plate }))
  const res = await call(router, 'POST', '/read-plate', { body: { images: [jpegUri()] } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.serial_number, '123')
  assert.equal(calls[0].body.model, 'claude-opus-5-6')
  assert.equal(calls[0].body.output_config.effort, 'high')
})

test('a model that does not know the effort setting is asked again without it', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'k', equipmentModel: 'older-model' })
  const calls = stubFetch(t, (u, init) => JSON.parse(init.body).output_config.effort
    ? { status: 400, body: { error: { message: 'This model does not support the effort parameter.' } } }
    : { body: plate })
  const res = await call(router, 'POST', '/read-plate', { body: { images: [jpegUri()] } })
  assert.equal(res.statusCode, 200)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].body.output_config.format, 'still asks for structured output')
})

test('a cut-off drafting answer is reported, not read as "no maintenance"', async (t) => {
  const card = { equipment: { slug: 'p', name: 'Pump' }, docs: [{ id: 'd', title: 'Manual', type: 'other', status: 'confirmed', fileId: 'f1' }], drafts: [] }
  const drafts = createDrafts({
    dataDir: tmpDir(t), drive: null, uploadFile: null, draftModel: () => 'm', vessel: () => '', log: () => {}, error: () => {},
    anthropic: async () => ({ stop_reason: 'max_tokens', content: [] })
  })
  await drafts.draft(card, { tasks: [], items: [] }, async () => {})
  assert.equal(card.draftState, 'error')
  assert.match(card.draftError, /cut off/)
})
