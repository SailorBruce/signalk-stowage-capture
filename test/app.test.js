'use strict'
// The phone app itself, run against a stub page: no browser needed.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const LOCATIONS = [
  { id: 'salon', name: 'Salon', type: 'storage_space', parent_id: null },
  { id: 'bin', name: 'Red filter bin', type: 'container', parent_id: 'salon' }
]
const CAPTURE = '/plugins/signalk-stowage-capture'
const STOWAGE = '/plugins/signalk-stowage-mgmt'

// items: existing inventory, updated by the app's calls as Stowage Management
// would. ai: Claude's answer; without it the app runs unconfigured.
function startApp ({ items = [], ai = null, fail = () => false } = {}) {
  const calls = []
  const elements = {}
  const listeners = {}
  const element = id => elements[id] || (elements[id] = {
    innerHTML: '', textContent: '', value: '', hidden: false, scrollTop: 0, addEventListener: (type, fn) => { if (id === 'app') listeners[type] = fn }
  })
  const document = {
    visibilityState: 'visible',
    activeElement: null,
    getElementById: element,
    addEventListener () {},
    querySelector: () => null,
    createElement: () => ({ getContext: () => ({ drawImage () {} }), toDataURL: () => 'data:image/jpeg;base64,AAAA' })
  }
  class Image { set src (_) { this.naturalWidth = this.naturalHeight = 100; setImmediate(() => this.onload()) } }
  const fetch = async (url, init) => {
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
    if (url === CAPTURE + '/status') return reply(200, { configured: !!ai, version: 'test' })
    if (url === CAPTURE + '/identify') return reply(200, ai)
    const existing = items.find(i => url.startsWith(STOWAGE + '/items/' + i.id))
    if (existing) {
      if (init.method === 'GET') return reply(200, existing)
      const json = typeof init.body === 'string' ? JSON.parse(init.body) : null
      calls.push({ method: init.method, path: url.slice((STOWAGE + '/items/' + existing.id).length), body: json })
      if (fail(init.method, url, json)) return reply(500, { error: 'made to fail' })
      const placement = /\/placements\/(.+)$/.exec(url)
      if (placement) existing.placements.find(p => p.id === placement[1]).quantity = json.quantity
      else if (init.method === 'PATCH') Object.assign(existing, json)
      return reply(200, existing)
    }
    if (url === STOWAGE + '/items' && init.method === 'GET') return reply(200, items)
    if (url === STOWAGE + '/locations') return reply(200, LOCATIONS)
    if (url === STOWAGE + '/items' && init.method === 'POST') return reply(201, { id: 'i1', ...JSON.parse(init.body) })
    if (url.startsWith(STOWAGE + '/items/')) return reply(200, { id: 'i1' })
    if (url.startsWith(STOWAGE + '/')) return reply(200, url.endsWith('/sites') ? [] : init.method === 'GET' ? [] : { id: 'c1', name: 'x' })
    return reply(404, { error: 'not installed' })
  }
  const window = { scrollY: 0, scrollTo () {}, confirm: () => true }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'), {
    window, document, fetch, Image, Blob, atob, setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL () {} },
    localStorage: { getItem: () => null, setItem () {} }
  })
  const app = element('app')
  const until = async (what, re) => {
    for (let i = 0; i < 200; i++) { if (re.test(app.innerHTML)) return; await new Promise(resolve => setTimeout(resolve, 5)) }
    assert.fail('never reached: ' + what)
  }
  const tap = (act, attrs = {}) => {
    const el = { tagName: 'BUTTON', getAttribute: k => k === 'data-act' ? act : attrs[k] }
    listeners.click({ target: { closest: () => el }, preventDefault () {} })
  }
  const photo = () => listeners.change({ target: { hasAttribute: k => k === 'data-file', files: [{}], value: '' } })
  const change = (act, value) => listeners.change({ target: { value, checked: value, hasAttribute: () => false, getAttribute: k => k === 'data-act' ? act : null } })
  return { app, until, tap, photo, calls, change, element, input: (bind, value) => listeners.input({ target: { getAttribute: k => k === 'data-bind' ? bind : null, value } }) }
}

test('a second item can be captured after the first is saved', async () => {
  const { app, until, tap, photo, input } = startApp()
  await until('first photo screen', /Photograph the item/)
  for (const n of ['first', 'second']) {
    photo()
    await until(n + ' photo ready', /data-act="tolocation" >/)
    tap('tolocation')
    assert.match(app.innerHTML, /id="loclist"/, 'Next: location opens the location screen for the ' + n + ' item')
    assert.match(app.innerHTML, /Salon/)
    await new Promise(resolve => setTimeout(resolve, 20))
    tap('pickloc', { 'data-id': 'salon' })
    tap('toreview')
    await until(n + ' confirm screen', /data-act="save"/)
    assert.match(app.innerHTML, /<\/div><\/div><div class="footer">/, 'the buttons sit after the scrolling page, not in it')
    input('form.name', n + ' part')
    tap('save')
    await until(n + ' item saved', /data-act="newitem">📷 Capture next item/)
    tap('newitem')
  }
})

const AI = { name: 'Jabsco raw water pump 29470-2531', manufacturer: 'Jabsco', part_number: '29470-2531', serial_number: 'JB-77812', description: 'Raw water pump for the genset.', quantity: 1, existing_categories: [], new_categories: [], maintenance_tasks: [], confidence: 'high', checks: [] }
const pump = (more = {}) => ({ id: 'p1', name: 'Pump', notes: 'Bought used.', actual_quantity: 2, target_quantity: null, expires_at: null, acquired_date: null, price_paid: null, location_id: 'bin', thumbnail: 'data:old', categories: [], placements: [], ...more })

async function toConfirm (a, loc = 'bin') {
  await a.until('photo screen', /Photograph the item/)
  a.photo()
  await a.until('photo ready', /data-act="tolocation" >/)
  a.tap('tolocation')
  await a.until('identified', /Identified:/)
  a.tap('pickloc', { 'data-id': loc })
  a.tap('toreview')
  await a.until('confirm screen', /data-act="save"/)
}

test('adding 0 to an existing item changes its details and not its quantity', async () => {
  const item = pump()
  const a = startApp({ items: [item], ai: AI })
  await toConfirm(a)
  assert.match(a.app.innerHTML, /<details class="inv"><summary/, 'folded when no duplicate is suspected')
  a.tap('invtoggle')
  assert.match(a.app.innerHTML, /<details class="inv" open>/)
  assert.match(a.app.innerHTML, /Recorded at this location/, 'items in the container are listed to pick from')
  a.tap('pickitem', { 'data-id': 'p1' })
  a.tap('qtyzero')
  a.tap('exname')
  a.tap('save')
  await a.until('updated', /Updated ✓/)
  assert.equal(item.actual_quantity, 2)
  assert.equal(item.name, AI.name)
  assert.equal(item.notes, 'Bought used.\nManufacturer: Jabsco\nPart number: 29470-2531\nSerial number: JB-77812')
  assert.equal(item.thumbnail, 'data:old', 'the thumbnail is kept unless you ask to replace it')
  assert.ok(!a.calls.some(c => c.body && 'actual_quantity' in c.body), 'no quantity is sent')
  assert.match(a.app.innerHTML, /Quantity unchanged \(2\)/)
})

test('details the record already has are not added again', async () => {
  const item = pump({ name: 'Jabsco pump', notes: 'PN 29470 2531, s/n JB77812' })
  const a = startApp({ items: [item], ai: { ...AI, duplicate_item_id: 'p1' } })
  await toConfirm(a)
  a.tap('qtyzero')
  a.tap('save')
  await a.until('updated', /Updated ✓/)
  assert.deepEqual(a.calls.map(c => c.method + ' ' + c.path), ['POST /attachments'])
})

test('the quantity to add steps down to 0; a new item needs at least 1', async () => {
  const a = startApp({ items: [pump()], ai: { ...AI, duplicate_item_id: 'p1' } })
  await toConfirm(a)
  assert.match(a.app.innerHTML, /<details class="inv" open><summary data-act="invtoggle">Looks like you already have this/, 'open when a duplicate is suspected')
  a.tap('invtoggle')
  assert.match(a.app.innerHTML, /Adding to Pump/, 'folded, it still says what will happen')
  a.tap('qty', { 'data-d': '-1' })
  assert.equal(a.element('qty').value, 0)
  a.tap('qty', { 'data-d': '-1' })
  assert.equal(a.element('qty').value, 0)
  a.change('mode', 'new')
  assert.match(a.app.innerHTML, /min="1" data-bind="form.qty" value="1"/)
  a.change('mode', 'merge')
  a.input('form.qty', '-2')
  a.tap('save')
  assert.match(a.app.innerHTML, /Confirm details/, 'a negative quantity is refused')
  assert.equal(a.calls.length, 0)
})

test('adding 0 works for an item split across other locations, and stays put', async () => {
  const item = pump({ location_id: null, placements: [{ id: 'pl', location_id: 'salon', quantity: 2 }] })
  const a = startApp({ items: [item], ai: { ...AI, duplicate_item_id: 'p1' } })
  await toConfirm(a)
  a.tap('qtyzero')
  a.tap('save')
  await a.until('updated', /Updated ✓/)
  assert.equal(item.placements[0].quantity, 2)
  assert.match(item.notes, /Serial number: JB-77812/)
})

test('trying again after the quantity failed adds it once', async () => {
  const item = pump(); let broken = true
  const a = startApp({ items: [item], ai: { ...AI, duplicate_item_id: 'p1' }, fail: (m, u, b) => broken && b && 'actual_quantity' in b })
  await toConfirm(a)
  a.tap('save')
  await a.until('failure', /Back to edit/)
  broken = false
  a.tap('back', { 'data-to': 'review' })
  a.tap('save')
  await a.until('updated', /Updated ✓/)
  assert.equal(item.actual_quantity, 3)
  assert.equal(item.notes.match(/Serial number/g).length, 1)
})

test('notes edited elsewhere in the meantime are not overwritten', async () => {
  const items = [pump()]
  const a = startApp({ items, ai: { ...AI, duplicate_item_id: 'p1' } })
  await toConfirm(a)
  items[0] = pump({ notes: 'Rebuilt in June.' })
  a.tap('qtyzero')
  a.tap('save')
  await a.until('shown again with the current notes', /Rebuilt in June\.\nManufacturer/)
  assert.equal(a.calls.length, 0)
  assert.equal(items[0].notes, 'Rebuilt in June.')
})
