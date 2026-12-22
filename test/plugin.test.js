'use strict'
// The plugin's shape and lifecycle: what Signal K, the App Store CI and the
// plugin registry check when they load it.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpDir, fakeApp, fakeRouter, call } = require('./helpers')
const pkg = require('../package.json')
const createPlugin = require('../plugin/index.js')

test('exports a function that returns a plugin with id, name, start and stop', (t) => {
  assert.equal(typeof createPlugin, 'function')
  const plugin = createPlugin(fakeApp(tmpDir(t)))
  assert.equal(plugin.id, 'signalk-stowage-capture')
  assert.equal(plugin.id, pkg.name)
  assert.equal(typeof plugin.name, 'string')
  assert.equal(typeof plugin.start, 'function')
  assert.equal(typeof plugin.stop, 'function')
  assert.equal(typeof plugin.registerWithRouter, 'function')
})

// Every setting, including those a checkbox reveals.
function allSettings (schema) {
  const revealed = Object.values(schema.dependencies || {}).map(d => d.oneOf[1].properties)
  return Object.assign({}, ...revealed, schema.properties)
}

test('schema is a JSON Schema object with a default for every setting', (t) => {
  const plugin = createPlugin(fakeApp(tmpDir(t)))
  const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
  assert.equal(schema.type, 'object')
  for (const [key, prop] of Object.entries(allSettings(schema))) {
    assert.ok('default' in prop, `setting ${key} has no default`)
    assert.ok(['string', 'number', 'boolean', 'integer'].includes(prop.type), `setting ${key} has type ${prop.type}`)
  }
})

test('secrets are masked in the admin UI', (t) => {
  const plugin = createPlugin(fakeApp(tmpDir(t)))
  assert.equal(plugin.uiSchema.anthropicApiKey['ui:widget'], 'password')
  assert.equal(plugin.uiSchema.googleClientSecret['ui:widget'], 'password')
})

function schemaDefaults (plugin) {
  const schema = typeof plugin.schema === 'function' ? plugin.schema() : plugin.schema
  return Object.fromEntries(Object.entries(allSettings(schema)).map(([k, v]) => [k, v.default]))
}

test('starts and stops with empty settings and with the schema defaults', (t) => {
  for (const opts of [{}, undefined, null]) {
    const app = fakeApp(tmpDir(t))
    const plugin = createPlugin(app)
    plugin.start(opts)
    assert.match(app.status, /no API key/)
    plugin.stop()
  }
  const app = fakeApp(tmpDir(t))
  const plugin = createPlugin(app)
  plugin.start(schemaDefaults(plugin))
  plugin.stop()
  assert.deepEqual(app.errors, [])
})

test('reports Ready with an API key, and can be restarted', (t) => {
  const app = fakeApp(tmpDir(t))
  const plugin = createPlugin(app)
  plugin.start({ anthropicApiKey: 'sk-test' })
  assert.match(app.status, /^Ready/)
  plugin.stop()
  plugin.start({})
  assert.match(app.status, /no API key/)
  plugin.stop()
  plugin.stop() // stopping twice is harmless
})

test('works with a minimal app object (no data folder or status callbacks)', () => {
  const plugin = createPlugin({})
  plugin.start({})
  plugin.stop()
})

test('routes take Signal K access levels; Drive connection stays admin-only', (t) => {
  const plugin = createPlugin(fakeApp(tmpDir(t)))
  const router = fakeRouter()
  plugin.registerWithRouter(router)
  const level = (m, p) => (router.find(m, p) || {}).level
  assert.equal(level('GET', '/status'), 'readonly')
  assert.equal(level('POST', '/identify'), 'readwrite')
  assert.equal(level('POST', '/identify-equipment'), 'readwrite')
  assert.equal(level('POST', '/media'), 'readwrite')
  assert.equal(level('GET', '/media/:id'), 'readonly')
  for (const p of ['/drive/connect', '/drive/callback', '/drive/token', '/drive/cancel', '/drive/disconnect']) {
    assert.equal(level('POST', p), 'admin', `${p} should be admin-only`)
  }
})

test('on servers without router.access every route is registered (admin-only)', (t) => {
  const plugin = createPlugin(fakeApp(tmpDir(t)))
  const router = fakeRouter({ withAccess: false })
  plugin.registerWithRouter(router)
  assert.ok(router.routes.length > 10)
  assert.ok(router.routes.every(r => r.level === 'admin'))
})

test('GET /status reports version and settings', async (t) => {
  const app = fakeApp(tmpDir(t))
  const plugin = createPlugin(app)
  plugin.start({ consumableCategory: ' Spares ' })
  t.after(() => plugin.stop())
  const router = fakeRouter()
  plugin.registerWithRouter(router)
  const res = await call(router, 'GET', '/status')
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.version, pkg.version)
  assert.equal(res.body.configured, false)
  assert.equal(res.body.drive, false)
  assert.equal(res.body.review, 0)
  assert.equal(res.body.consumableCategory, 'Spares')
  assert.equal(res.body.model, 'claude-haiku-5-5')
  assert.equal(res.body.equipmentModel, 'claude-opus-5-6')
})

test('package.json carries the App Store fields', () => {
  for (const k of ['signalk-node-server-plugin', 'signalk-webapp']) assert.ok(pkg.keywords.includes(k), k)
  assert.equal(pkg.main || 'plugin/index.js', 'plugin/index.js')
  assert.ok(pkg.signalk.displayName)
  assert.ok(pkg.signalk.appIcon)
  // The App Store shows at most six, from the served public/ folder.
  const shots = pkg.signalk.screenshots
  assert.ok(shots.length > 0 && shots.length <= 6)
  for (const s of shots.concat(pkg.signalk.appIcon)) assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', s)), `${s} is missing`)
  for (const k of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = Object.keys(pkg[k] || {})
    for (const companion of pkg.signalk.recommends || []) assert.ok(!deps.includes(companion), `${companion} must not be in ${k}`)
  }
})

test('the settings page says whether rclone was found', async (t) => {
  const app = fakeApp(tmpDir(t))
  app.config = { version: '2.38.0' }
  const plugin = createPlugin(app)
  plugin.start({ rclonePath: require('path').join(tmpDir(t), 'no-such-rclone') })
  t.after(() => plugin.stop())
  await new Promise(resolve => setTimeout(resolve, 300))
  const schema = plugin.schema()
  assert.match(allSettings(schema).rclonePath.description, /Not found on this server/)
  assert.match(schema.properties.showManualSettings.description, /rclone was not found/)
  assert.match(app.status, /Finding manuals needs rclone/)
})

const SETTINGS = ['anthropicApiKey', 'consumableCategory', 'equipmentModel', 'googleClientId', 'googleClientSecret', 'maxDocs', 'maxSearches', 'model', 'rclonePath', 'stagingFolder', 'vesselContext']

function schemaOn (t, version) {
  const app = fakeApp(tmpDir(t))
  if (version) app.config = { version }
  const plugin = createPlugin(app)
  return { schema: plugin.schema(), order: plugin.uiSchema['ui:order'] }
}

test('from server 2.32.0 the settings page is short, and checkboxes reveal the rest', (t) => {
  for (const v of ['2.32.0', '2.38.2', '3.0.0', '2.40.0-beta.1']) {
    const { schema, order } = schemaOn(t, v)
    assert.deepEqual(Object.keys(schema.properties), ['anthropicApiKey', 'vesselContext', 'consumableCategory', 'showManualSettings', 'showModelSettings'], v)
    const keys = Object.keys(allSettings(schema))
    for (const k of SETTINGS) assert.ok(keys.includes(k), k)
    for (const k of keys) assert.ok(order.includes(k), `${k} has no place on the page`)
  }
})

test('older or unknown servers list every setting, since they cannot reveal any', (t) => {
  for (const v of ['2.31.1', '1.46.3', undefined]) {
    const { schema } = schemaOn(t, v)
    assert.deepEqual(Object.keys(schema.properties).sort(), SETTINGS, String(v))
    assert.equal(schema.dependencies, undefined)
  }
})
