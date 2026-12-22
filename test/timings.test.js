'use strict'
// Timing records (plugin/timings.js) and the /timings route.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { tmpDir, call, stubFetch, jpegUri, loadPlugin } = require('./helpers')
const { createTimings } = require('../plugin/timings.js')

test('groups by step, model and effort, and survives a restart', async (t) => {
  const dataDir = tmpDir(t)
  const make = () => createTimings({ dataDir, version: '1', log: m => { throw new Error(m) } })
  const a = make()
  for (const effort of ['medium', 'medium', 'high']) {
    const x = a.start('nameplate close-up', { model: 'm', effort })
    x.add({ input_tokens: 100, output_tokens: 10 }); x.add({ input_tokens: 50, output_tokens: 5 })
    x.end(true)
  }
  a.start('nameplate close-up', { model: 'm', effort: 'high' }).end(false)
  await a.saved()
  const rows = make().summary()
  assert.equal(rows.length, 2)
  const med = rows.find(r => r.effort === 'medium'); const high = rows.find(r => r.effort === 'high')
  assert.equal(med.runs, 2); assert.equal(med.input_tokens, 150); assert.equal(med.output_tokens, 15)
  assert.equal(high.runs, 1); assert.equal(high.failed, 1, 'a failed call is counted but not averaged')
})

test('a damaged file is ignored', (t) => {
  const dataDir = tmpDir(t)
  fs.writeFileSync(path.join(dataDir, 'timings.json'), '{oops')
  assert.deepEqual(createTimings({ dataDir, version: '1', log: () => {} }).summary(), [])
})

test('reading a plate records its time, tokens and effort, but no answer', async (t) => {
  const { router, dir } = loadPlugin(t, { anthropicApiKey: 'k' })
  const calls = stubFetch(t, () => ({ body: { usage: { input_tokens: 900, output_tokens: 80 }, content: [{ type: 'text', text: '{"plate_text":"SECRET-SN","serial_number":"SECRET-SN","serial_status":"read"}' }] } }))
  const res = await call(router, 'POST', '/read-plate', { body: { images: [jpegUri()], effort: 'medium' } })
  assert.equal(res.body.output_tokens, 80)
  assert.equal(calls[0].body.output_config.effort, 'medium')
  await call(router, 'POST', '/read-plate', { body: { images: [jpegUri()], effort: 'silly' } })
  assert.equal(calls[1].body.output_config.effort, 'high', 'an unknown effort falls back to the default')
  const { body } = await call(router, 'GET', '/timings')
  assert.deepEqual(body.steps.map(s => [s.step, s.effort, s.runs]).sort(), [['nameplate close-up', 'high', 1], ['nameplate close-up', 'medium', 1]])
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(!fs.readFileSync(path.join(dir, 'timings.json'), 'utf8').includes('SECRET-SN'))
})
