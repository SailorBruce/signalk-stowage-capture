'use strict'
// Shared test helpers. No dependencies: Node's own test runner, streams and
// temporary folders only, so `npm test` runs from the published package.

const fs = require('fs')
const os = require('os')
const path = require('path')
const { Readable } = require('stream')

/** A fresh temporary folder, removed when the test ends. */
function tmpDir (t, prefix = 'stowage-capture-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** The parts of the Signal K server app object the plugin uses. */
function fakeApp (dataDir) {
  const app = {
    logs: [],
    errors: [],
    status: null,
    getDataDirPath: () => dataDir,
    debug: m => app.logs.push(String(m)),
    error: m => app.errors.push(String(m)),
    setPluginStatus: m => { app.status = m },
    setPluginError: m => { app.status = 'error: ' + m }
  }
  return app
}

/**
 * A stand-in for the router Signal K passes to registerWithRouter. It records
 * each route with the access level it was registered with: 'admin' for a
 * route registered directly, or the level given to router.access().
 */
function fakeRouter ({ withAccess = true } = {}) {
  const routes = []
  const add = (level) => {
    const r = {}
    for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
      r[m] = (p, ...handlers) => { routes.push({ method: m.toUpperCase(), path: p, level, handler: handlers[handlers.length - 1] }); return r }
    }
    r.use = () => r
    return r
  }
  const router = add('admin')
  if (withAccess) router.access = level => add(level)
  router.routes = routes
  router.find = (method, p) => routes.find(r => r.method === method && r.path === p)
  return router
}

/**
 * Call a recorded route. body is sent as a raw JSON stream (as the webapp's
 * vendor content type arrives); rawBody sends bytes as they are.
 */
function call (router, method, p, { body, rawBody, params = {} } = {}) {
  const route = router.find(method, p)
  if (!route) throw new Error(`no route ${method} ${p}`)
  const bytes = rawBody !== undefined ? rawBody : body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = Readable.from(bytes.length ? [bytes] : [])
  req.params = params
  req.headers = { 'content-type': 'application/vnd.stowage-capture+json' }
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      headers: {},
      status (c) { this.statusCode = c; return this },
      set (k, v) { this.headers[k.toLowerCase()] = v; return this },
      type (t) { this.headers['content-type'] = t; return this },
      json (o) { this.body = o; resolve(this) },
      send (o) { this.body = o; resolve(this) },
      sendFile (f) { this.file = f; resolve(this) }
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

/**
 * Replace global fetch for one test. handler(url, init) returns
 * { status, body } (body is JSON-encoded unless it is a string).
 */
function stubFetch (t, handler) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : init.body })
    const r = await handler(String(url), init)
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body)
    return {
      ok: (r.status || 200) < 400,
      status: r.status || 200,
      text: async () => text,
      json: async () => JSON.parse(text)
    }
  }
  t.after(() => { globalThis.fetch = real })
  return calls
}

/** A tiny valid JPEG (SOI marker, an APP0 header, EOI), as a data URI. */
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
const jpegUri = () => 'data:image/jpeg;base64,' + JPEG.toString('base64')

/** Load the plugin with a fake app and a temporary data folder. */
function loadPlugin (t, opts = {}) {
  const dir = tmpDir(t)
  const app = fakeApp(dir)
  const plugin = require('../plugin/index.js')(app)
  plugin.start(opts)
  t.after(() => plugin.stop())
  const router = fakeRouter()
  plugin.registerWithRouter(router)
  return { plugin, app, router, dir }
}

module.exports = { tmpDir, fakeApp, fakeRouter, call, stubFetch, JPEG, jpegUri, loadPlugin }
