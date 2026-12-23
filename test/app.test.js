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

function startApp () {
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
    if (url === CAPTURE + '/status') return reply(200, { configured: false, version: 'test' })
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
  return { app, until, tap, photo, input: (bind, value) => listeners.input({ target: { getAttribute: k => k === 'data-bind' ? bind : null, value } }) }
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
    input('form.name', n + ' part')
    tap('save')
    await until(n + ' item saved', /data-act="newitem">📷 Capture next item/)
    tap('newitem')
  }
})
