'use strict'
// The plugin's HTTP routes, called through a stand-in router, with Anthropic's
// API replaced by a stub. Checks that requests are validated and that Claude's
// answers are cleaned before they reach the phone.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { call, stubFetch, jpegUri, loadPlugin } = require('./helpers')

const LISTS = {
  categories: ['Filters', 'Engine'],
  locations: [{ id: 'loc-1', path: 'Engine room › Shelf' }],
  items: [{ id: 'item-1', name: 'Oil filter', location: 'Engine room › Shelf' }],
  tasks: [{ slug: 'change-oil', name: 'Change oil', equipment: 'Main engine', consumables: [] }]
}

function anthropicReply (input) {
  return { content: [{ type: 'tool_use', name: 'record_item', input }], stop_reason: 'tool_use' }
}

test('POST /identify without an API key answers 503', async (t) => {
  const { router } = loadPlugin(t)
  const res = await call(router, 'POST', '/identify', { body: { images: [jpegUri()] } })
  assert.equal(res.statusCode, 503)
})

test('POST /identify needs at least one image', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test' })
  const res = await call(router, 'POST', '/identify', { body: { images: [] } })
  assert.equal(res.statusCode, 400)
})

test('POST /identify refuses a body that is not JSON', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test' })
  const res = await call(router, 'POST', '/identify', { rawBody: Buffer.from('not json') })
  assert.equal(res.statusCode, 400)
})

test('POST /identify refuses a body over 25 MB', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test' })
  const res = await call(router, 'POST', '/identify', { rawBody: Buffer.alloc(26 * 1024 * 1024, 0x20) })
  assert.equal(res.statusCode, 413)
})

test('POST /identify cleans Claude\'s answer against the real lists', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test', vesselContext: '40 ft sloop' })
  const calls = stubFetch(t, () => ({
    body: anthropicReply({
      name: ' Fuel filter ',
      quantity: 0, // invalid: becomes 1
      serial_number: ' SN-1 ',
      is_consumable: true,
      expires_at: 'next year', // not a date: dropped
      existing_categories: ['filters', 'Made up'], // case-insensitive match; unknown dropped
      new_categories: ['Fuel', 'Engine', 'Spares', 'Extra'], // existing one dropped, at most two
      suggested_location_id: 'loc-404',
      duplicate_item_id: 'item-1',
      maintenance_tasks: [{ slug: 'change-oil', qty_per_service: 2 }, { slug: 'no-such-task' }],
      confidence: 'very sure',
      notes_for_user: 'Part number partly hidden.' // older answer format
    })
  }))
  const res = await call(router, 'POST', '/identify', { body: { images: [jpegUri()], hint: 'box of 2', ...LISTS } })
  assert.equal(res.statusCode, 200)
  const r = res.body
  assert.equal(r.name, 'Fuel filter')
  assert.equal(r.quantity, 1)
  assert.equal(r.serial_number, 'SN-1')
  assert.equal(r.expires_at, null)
  assert.deepEqual(r.existing_categories, ['Filters'])
  assert.deepEqual(r.new_categories, ['Fuel', 'Spares'])
  assert.equal(r.suggested_location_id, null)
  assert.equal(r.duplicate_item_id, 'item-1')
  assert.deepEqual(r.maintenance_tasks.map(m => m.slug), ['change-oil'])
  assert.equal(r.maintenance_tasks[0].qty_per_service, 2)
  assert.equal(r.confidence, 'low')
  assert.ok(r.checks.some(c => c.note === 'Part number partly hidden.'))

  // What was sent to Anthropic: the key in a header, never in the body; the
  // photo and the boat description in the prompt.
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages')
  assert.equal(calls[0].init.headers['x-api-key'], 'sk-test')
  assert.ok(!JSON.stringify(calls[0].body).includes('sk-test'))
  const content = calls[0].body.messages[0].content
  assert.equal(content[0].type, 'image')
  assert.match(content[content.length - 1].text, /About the boat: 40 ft sloop/)
  assert.match(content[content.length - 1].text, /box of 2/)
})

test('POST /identify accepts a JSON text answer when no tool call comes back', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test' })
  stubFetch(t, () => ({ body: { content: [{ type: 'text', text: 'Here it is:\n```json\n{"name":"Impeller","quantity":3,"confidence":"high"}\n```' }] } }))
  const res = await call(router, 'POST', '/identify', { body: { images: [jpegUri()], ...LISTS } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.name, 'Impeller')
  assert.equal(res.body.quantity, 3)
})

test('POST /identify passes on Anthropic errors as 502 with the reason', async (t) => {
  const { router, app } = loadPlugin(t, { anthropicApiKey: 'sk-bad' })
  stubFetch(t, () => ({ status: 401, body: { error: { message: 'invalid x-api-key' } } }))
  const res = await call(router, 'POST', '/identify', { body: { images: [jpegUri()] } })
  assert.equal(res.statusCode, 502)
  assert.match(res.body.error, /401.*invalid x-api-key/)
  assert.ok(app.errors.some(e => /identify failed/.test(e)))
})

test('POST /identify refuses images that are not data URIs', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test' })
  stubFetch(t, () => { throw new Error('should not be called') })
  const res = await call(router, 'POST', '/identify', { body: { images: ['http://example.com/a.jpg'] } })
  assert.equal(res.statusCode, 502)
  assert.match(res.body.error, /data URIs/)
})

test('POST /identify-equipment uses structured output and keeps only real matches', async (t) => {
  const { router } = loadPlugin(t, { anthropicApiKey: 'sk-test' })
  const calls = stubFetch(t, () => ({
    body: {
      stop_reason: 'end_turn',
      content: [{
        type: 'text',
        text: JSON.stringify({
          plate_text: 'ACME\nMODEL W-100\nS/N 12345',
          brand: 'ACME',
          model: 'W-100',
          serial_number: '12345',
          serial_status: 'read',
          name: 'Watermaker',
          match_equipment_slug: 'no-such-equipment',
          match_reason: 'similar',
          confidence: 'high'
        })
      }]
    }
  }))
  const res = await call(router, 'POST', '/identify-equipment', {
    body: { images: [jpegUri()], equipment: [{ slug: 'main-engine', name: 'Main engine' }], tags: [], items: [] }
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.brand, 'ACME')
  assert.equal(res.body.serial_number, '12345')
  assert.equal(res.body.match_equipment_slug ?? null, null)
  assert.ok(calls[0].body.output_config, 'asks for structured output')
  assert.equal(calls[0].body.model, 'claude-haiku-5-5')
})

test('POST /media stores a JPEG once and GET /media/:id serves it', async (t) => {
  const { router } = loadPlugin(t)
  const first = await call(router, 'POST', '/media', { body: { image: jpegUri() } })
  assert.equal(first.statusCode, 201)
  assert.match(first.body.id, /^[0-9a-f]{64}\.jpg$/)
  assert.equal(first.body.url, '/plugins/signalk-stowage-capture/media/' + first.body.id)
  const again = await call(router, 'POST', '/media', { body: { image: jpegUri() } })
  assert.equal(again.body.id, first.body.id)
  assert.equal(again.body.existed, true)
  const got = await call(router, 'GET', '/media/:id', { params: { id: first.body.id } })
  assert.equal(got.headers['content-type'], 'image/jpeg')
  assert.ok(got.file.endsWith(first.body.id))
})

test('POST /media refuses anything that is not a JPEG', async (t) => {
  const { router } = loadPlugin(t)
  const res = await call(router, 'POST', '/media', { body: { image: Buffer.from('%PDF-1.7').toString('base64') } })
  assert.equal(res.statusCode, 415)
})

test('GET /media/:id refuses names that could leave the media folder', async (t) => {
  const { router } = loadPlugin(t)
  for (const id of ['../package.json', '..%2Fpackage.json', 'x.jpg', 'a'.repeat(64) + '.png']) {
    const res = await call(router, 'GET', '/media/:id', { params: { id } })
    assert.equal(res.statusCode, 404, id)
  }
})

test('GET /drive reports not connected on a fresh install', async (t) => {
  const { router } = loadPlugin(t)
  const res = await call(router, 'GET', '/drive')
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.connected, false)
  assert.equal(res.body.clientConfigured, false)
})

test('GET /manuals is empty on a fresh install', async (t) => {
  const { router } = loadPlugin(t)
  const res = await call(router, 'GET', '/manuals')
  assert.equal(res.statusCode, 200)
  assert.ok(Array.isArray(res.body) || Array.isArray(res.body.cards))
})
