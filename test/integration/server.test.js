'use strict'
// Runs against a real Signal K server with this plugin installed, as in the
// Signal K plugin CI's integration job (it sets SIGNALK_URL). Skipped otherwise.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const pkg = require('../../package.json')

const base = (process.env.SIGNALK_URL || '').replace(/\/$/, '')
const opts = { skip: !base && 'SIGNALK_URL is not set' }

test('the webapp page is served', opts, async () => {
  const res = await fetch(`${base}/${pkg.name}/`)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /Stowage Capture/)
})

test('the plugin answers /status', opts, async () => {
  const res = await fetch(`${base}/plugins/${pkg.name}/status`)
  // 401 when the server has security on and the test isn't signed in.
  assert.ok([200, 401].includes(res.status), `status ${res.status}`)
  if (res.status === 200) {
    const s = await res.json()
    assert.equal(s.version, pkg.version)
    assert.equal(typeof s.configured, 'boolean')
  }
})

test('the app icon is served', opts, async () => {
  const res = await fetch(`${base}/${pkg.name}/assets/icons/icon-512.png`)
  assert.equal(res.status, 200)
})
