'use strict'
/**
 * signalk-stowage-capture
 *
 * Server half of the photo-capture webapp. It does one job the browser can't
 * do safely: hold the Anthropic API key and ask Claude to identify an item
 * from its photo(s). Everything else (reading locations/categories, creating
 * the item, linking it to maintenance tasks) is done by the webapp directly
 * against signalk-stowage-mgmt and signalk-advanced-maintenance-tracker,
 * same-origin, riding the user's existing Signal K login — exactly how those
 * two plugins' own webapps talk to their APIs.
 *
 * Routes (mounted by Signal K at /plugins/signalk-stowage-capture):
 *   GET  /status              -> { configured, model }
 *   POST /identify            -> structured suggestion for one item
 *   POST /identify-equipment  -> nameplate reading for one piece of equipment
 *   POST /read-plate          -> second, close-up read of a cropped nameplate
 *   GET  /timings             -> how long each kind of Claude call takes
 *   POST /media               -> store a JPEG for a maintenance log note
 *   GET  /media/:id           -> serve a stored JPEG
 */

// Two models: a quick one for photos whose answer is checked on screen, and a
// careful one for the once-per-equipment work (nameplates, manuals, drafts).
const DEFAULT_MODEL = 'claude-haiku-5-5'
const DEFAULT_CAREFUL_MODEL = 'claude-opus-5-6'
// Settings saved before 0.4.0-beta.3 had four models, with these defaults.
const OLD_CAREFUL_DEFAULT = 'claude-opus-5-5'
// Newer models think before answering, and that counts toward max_tokens, so
// the limits leave room for it. They are caps: unused tokens aren't billed.
const MAX_TOKENS_PHOTO = 8000
const MAX_TOKENS_EQUIPMENT = 16000
// Fields Claude may attach a check to when identifying an item.
const ITEM_CHECK_FIELDS = ['name', 'quantity', 'part_number', 'serial_number', 'expires_at', 'location', 'tags', 'maintenance_tasks', 'other']
const VERSION = require('../package.json').version
// Blank by default: each owner describes their own boat in the settings.
const DEFAULT_VESSEL = ''
const vesselLine = v => (v || '').trim() ? `About the boat: ${v.trim()}` : ''
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const MAX_BODY = 25 * 1024 * 1024
const MAX_PDF_BODY = 90 * 1024 * 1024 // a manual added from the phone, base64
const DEFAULT_STAGING = 'advanced-maintenance-tracker-staging'
const { createDrive } = require('./drive')
const { clip } = require('./text')
const { createManuals } = require('./manuals')
const { createDrafts } = require('./drafts')
const { createMedia } = require('./media')
const { createTimings, NO_TIMINGS } = require('./timings')
const EFFORTS = ['low', 'medium', 'high']

const RCLONE_HELP = 'Only for finding manuals and filing them in Google Drive. rclone is a separate program (rclone.org) that the App Store can\'t install: see "Finding manuals: what you need" in the README. Leave as rclone if it is on the server\'s PATH, or give its full path, e.g. /home/node/.signalk/bin/rclone in the Docker image.'
const MAX_IMAGES = 4

// Signal K treats a plugin's routes as admin-only unless they are registered
// through router.access('readonly' | 'readwrite') (server 2.31.0+). Match
// signalk-stowage-mgmt 1.4.1: reads need Read Only, captures and manual review
// need Read/Write, and connecting or disconnecting Google Drive stays admin.
const ADMIN_ROUTES = new Set([
  'POST /drive/connect', 'POST /drive/callback', 'POST /drive/token',
  'POST /drive/cancel', 'POST /drive/disconnect'
])
function withRouteAccess (router) {
  const hasAccess = typeof router.access === 'function'
  const wrapped = { use (...a) { router.use(...a); return wrapped } }
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
    wrapped[m] = (path, ...handlers) => {
      const admin = ADMIN_ROUTES.has(m.toUpperCase() + ' ' + path)
      if (hasAccess && !admin) router.access(m === 'get' ? 'readonly' : 'readwrite')[m](path, ...handlers)
      else router[m](path, ...handlers)
      return wrapped
    }
  }
  return wrapped
}

module.exports = function (app) {
  // Test harnesses (the plugin registry, CI) may pass a minimal app object.
  for (const k of ['debug', 'error', 'setPluginStatus', 'setPluginError']) {
    if (typeof app[k] !== 'function') app[k] = () => {}
  }
  const plugin = {
    id: 'signalk-stowage-capture',
    name: 'Stowage Capture',
    description: 'Photo → identify → stow: add items to Stowage Management from your phone camera'
  }

  let options = {}
  let drive = null
  let timings = NO_TIMINGS
  let runCount = 0 // bumped by start and stop, so late async results are dropped
  let manuals = null
  let media = null

  // The settings page shows the everyday settings first; two checkboxes reveal
  // the rest, so it stays short. They only show and hide: hidden settings keep
  // their saved values and stay in use. All settings are saved flat, under the
  // same names as in earlier versions, so going back a version loses nothing.
  const MAIN_SETTINGS = {
    anthropicApiKey: {
      type: 'string',
      title: 'Anthropic API key',
      default: '',
      description: 'Used server-side only, to identify items from photos. Leave blank to use the ANTHROPIC_API_KEY environment variable. Without a key the app still works, but you type the details yourself.'
    },
    vesselContext: {
      type: 'string',
      title: 'About the boat',
      default: DEFAULT_VESSEL,
      description: 'Optional. Gives Claude context so it can tell which engine or system a part belongs to, e.g. "40 ft sailboat: Yanmar 3YM30 main engine, Onan 4 kW generator, Spectra watermaker, Webasto heater, 9.9 HP dinghy outboard."'
    },
    consumableCategory: {
      type: 'string',
      title: 'Consumable tag name',
      default: 'Consumable',
      description: 'Stowage category applied to items marked as consumables (created if missing).'
    }
  }
  const MANUAL_SETTINGS = {
    googleClientId: {
      type: 'string',
      title: 'Google OAuth client ID',
      default: '',
      description: 'From your own Google Cloud project (APIs & Services, Credentials, an OAuth client of type Desktop app). rclone\'s shared client is rate-limited and being retired, so this is needed to connect Drive.'
    },
    googleClientSecret: {
      type: 'string',
      title: 'Google OAuth client secret',
      default: ''
    },
    rclonePath: {
      type: 'string',
      title: 'rclone command',
      default: 'rclone',
      description: RCLONE_HELP
    },
    stagingFolder: {
      type: 'string',
      title: 'Google Drive staging folder',
      default: DEFAULT_STAGING,
      description: 'Created at the top of the connected account\'s My Drive. Changing it after connecting needs a reconnect.'
    },
    maxDocs: {
      type: 'number',
      title: 'Most documents to file per piece of equipment',
      default: 4
    },
    maxSearches: {
      type: 'number',
      title: 'Most web searches per manual search',
      default: 5,
      description: 'Each web search is billed by Anthropic in addition to the tokens.'
    }
  }
  const MODEL_SETTINGS = {
    model: {
      type: 'string',
      title: 'Quick model',
      default: DEFAULT_MODEL,
      description: 'Reads everyday photos, where you check the answer on screen: Add item, and the first look at equipment. Default ' + DEFAULT_MODEL + ' (fast and cheap).'
    },
    equipmentModel: {
      type: 'string',
      title: 'Careful model',
      default: DEFAULT_CAREFUL_MODEL,
      description: 'Does the work that runs once per piece of equipment, where a mistake is harder to spot: nameplate close-ups, finding manuals and drafting maintenance tasks. Default ' + DEFAULT_CAREFUL_MODEL + '.'
    }
  }
  const SHOW_MANUALS = {
    type: 'boolean',
    title: 'Show settings for finding manuals',
    default: false,
    description: 'Google Drive sign-in, rclone and search limits. Optional: only for finding equipment manuals and filing them in Google Drive.'
  }
  const SHOW_MODELS = {
    type: 'boolean',
    title: 'Show Claude model settings',
    default: false,
    description: 'Which Claude models are used. The defaults suit most boats.'
  }
  // Fields that appear when a checkbox is ticked.
  const revealedBy = (key, properties) => ({
    oneOf: [
      { properties: { [key]: { enum: [false] } } },
      { properties: { [key]: { enum: [true] }, ...properties } }
    ]
  })

  // The settings page says whether rclone was found, so a missing one is
  // noticed here rather than halfway through connecting Drive.
  plugin.schema = () => {
    const manualSettings = JSON.parse(JSON.stringify(MANUAL_SETTINGS))
    const showManuals = { ...SHOW_MANUALS }
    const d = drive && drive.status()
    const r = d && d.rclone
    if (r && r.checked) {
      manualSettings.rclonePath.description = RCLONE_HELP + (r.found
        ? ` Found: rclone ${r.version ? 'v' + r.version : ''} (${r.path}).`
        : ` Not found on this server (${r.path}): finding manuals is off until rclone is installed.`)
      showManuals.description += !r.found ? ' Not set up: rclone was not found on this server.'
        : d.connected ? ' Google Drive is connected.' : ' Google Drive is not connected yet.'
    }
    if (!canReveal()) {
      return { type: 'object', properties: { ...MAIN_SETTINGS, ...manualSettings, ...MODEL_SETTINGS } }
    }
    return {
      type: 'object',
      properties: { ...MAIN_SETTINGS, showManualSettings: showManuals, showModelSettings: { ...SHOW_MODELS } },
      dependencies: {
        showManualSettings: revealedBy('showManualSettings', manualSettings),
        showModelSettings: revealedBy('showModelSettings', MODEL_SETTINGS)
      }
    }
  }

  // Before 2.32.0 the admin UI dropped the part of the schema that reveals
  // settings, which would leave them unreachable: list everything there, and
  // wherever the version isn't known.
  function canReveal () {
    const m = /^(\d+)\.(\d+)\./.exec((app.config && app.config.version) || '')
    return !!m && (+m[1] > 2 || (+m[1] === 2 && +m[2] >= 32))
  }

  plugin.uiSchema = {
    'ui:order': [...Object.keys(MAIN_SETTINGS), 'showManualSettings', ...Object.keys(MANUAL_SETTINGS), 'showModelSettings', ...Object.keys(MODEL_SETTINGS), '*'],
    // Masked in the Signal K admin UI.
    anthropicApiKey: { 'ui:widget': 'password' },
    googleClientSecret: { 'ui:widget': 'password' }
  }

  plugin.start = function (opts) {
    options = upgradeOptions(opts || {})
    const dataDir = typeof app.getDataDirPath === 'function'
      ? app.getDataDirPath()
      : require('path').join(require('os').tmpdir(), 'signalk-stowage-capture')
    timings = createTimings({ dataDir, version: VERSION, log: m => app.debug(m) })
    media = createMedia({ dataDir, log: m => app.debug(m) })
    drive = createDrive({
      dataDir,
      log: m => app.debug(m),
      error: m => app.error(m),
      rclonePath: () => (options.rclonePath || 'rclone').trim(),
      folderName: () => (options.stagingFolder || DEFAULT_STAGING).trim(),
      clientId: () => (options.googleClientId || '').trim(),
      clientSecret: () => (options.googleClientSecret || '').trim()
    })
    const drafts = createDrafts({
      dataDir,
      drive,
      anthropic,
      uploadFile,
      draftModel: carefulModel,
      timings,
      vessel: () => options.vesselContext ?? DEFAULT_VESSEL,
      log: m => app.debug(m),
      error: m => app.error(m)
    })
    manuals = createManuals({
      dataDir,
      drive,
      anthropic,
      drafts,
      searchModel: carefulModel,
      timings,
      maxDocs: () => clampInt(options.maxDocs, 1, 8, 4),
      maxSearches: () => clampInt(options.maxSearches, 1, 15, 5),
      vessel: () => options.vesselContext ?? DEFAULT_VESSEL,
      log: m => app.debug(m),
      error: m => app.error(m)
    })
    // Daily check; the drive module only acts if the connection hasn't been
    // used for a week.
    clearInterval(keepAliveTimer)
    keepAliveTimer = setInterval(() => drive.keepAlive(), 24 * 3600 * 1000)
    const base = apiKey() ? `Ready, v${VERSION} (${model()}; careful work ${carefulModel()})` : `Running v${VERSION}, no API key: manual entry only`
    app.setPluginStatus(base)
    const run = ++runCount
    drive.checkRclone().then(r => {
      if (run !== runCount) return // stopped or restarted meanwhile
      app.setPluginStatus(base + (r.found ? `. rclone ${r.version ? 'v' + r.version : 'found'}` : '. Finding manuals needs rclone (not installed)'))
    }, () => {})
  }

  let keepAliveTimer = null
  plugin.stop = function () {
    runCount++
    if (drive) drive.cancelAuthorize()
    clearInterval(keepAliveTimer)
  }

  function apiKey () {
    return (options.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '').trim()
  }
  // Every setting falls back to a default when it is missing, so a settings
  // file saved by an older or newer version still works.
  function model () {
    return (options.model || DEFAULT_MODEL).trim()
  }
  function carefulModel () {
    return (options.equipmentModel || DEFAULT_CAREFUL_MODEL).trim()
  }

  // Settings saved when there were four models still have draftModel and
  // searchModel. Drop those, move the old default to the new one, keep a model
  // someone chose, and save, so the settings page shows what is used. This runs
  // once: afterwards the old keys are gone and any model typed in is kept.
  function upgradeOptions (o) {
    if (!('draftModel' in o) && !('searchModel' in o)) return o
    const { draftModel, searchModel, ...rest } = o
    const chosen = [o.equipmentModel, draftModel].map(m => String(m || '').trim()).find(m => m && m !== OLD_CAREFUL_DEFAULT)
    rest.equipmentModel = chosen || DEFAULT_CAREFUL_MODEL
    if (typeof app.savePluginOptions === 'function') {
      app.savePluginOptions(rest, e => { if (e) app.error('Could not save the updated model settings: ' + (e.message || e)) })
    }
    return rest
  }

  plugin.registerWithRouter = function (signalkRouter) {
    const router = withRouteAccess(signalkRouter)
    router.get('/status', (req, res) => {
      res.json({
        configured: !!apiKey(),
        version: VERSION,
        drive: drive ? drive.connected() : false,
        review: manuals ? manuals.list().filter(c => c.state !== 'done').length : 0,
        model: model(),
        equipmentModel: carefulModel(),
        consumableCategory: (options.consumableCategory || 'Consumable').trim()
      })
    })

    router.post('/identify', async (req, res) => {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message })
      }
      if (!apiKey()) {
        return res.status(503).json({ error: 'No Anthropic API key configured in the plugin settings' })
      }
      const images = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : []
      if (!images.length) return res.status(400).json({ error: 'images[] is required' })

      try {
        const result = await identify({
          images,
          hint: String(body.hint || '').slice(0, 500),
          categories: arr(body.categories).slice(0, 300),
          tasks: arr(body.tasks).slice(0, 300),
          items: arr(body.items).slice(0, 1000),
          locations: arr(body.locations).slice(0, 500),
          roles: arr(body.roles).map(String).slice(0, MAX_IMAGES)
        })
        res.json(result)
      } catch (e) {
        app.error(`identify failed: ${e.message}`)
        res.status(502).json({ error: e.message })
      }
    })

    router.post('/identify-equipment', async (req, res) => {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message })
      }
      if (!apiKey()) {
        return res.status(503).json({ error: 'No Anthropic API key configured in the plugin settings' })
      }
      const images = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : []
      if (!images.length) return res.status(400).json({ error: 'images[] is required' })

      try {
        const result = await identifyEquipment({
          images,
          hint: String(body.hint || '').slice(0, 500),
          equipment: arr(body.equipment).slice(0, 500),
          tags: arr(body.tags).map(String).slice(0, 300),
          items: arr(body.items).slice(0, 1000),
          roles: arr(body.roles).map(String).slice(0, MAX_IMAGES),
          effort: EFFORTS.includes(body.effort) ? body.effort : undefined
        })
        res.json(result)
      } catch (e) {
        app.error(`identify-equipment failed: ${e.message}`)
        res.status(502).json({ error: e.message })
      }
    })

    router.post('/read-plate', async (req, res) => {
      let body
      try {
        body = await readJson(req)
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message })
      }
      if (!apiKey()) {
        return res.status(503).json({ error: 'No Anthropic API key configured in the plugin settings' })
      }
      const images = (Array.isArray(body.images) ? body.images : body.image ? [body.image] : []).slice(0, MAX_IMAGES)
      if (!images.length) return res.status(400).json({ error: 'images[] is required' })
      try {
        res.json(await readPlate({ images, hint: String(body.hint || '').slice(0, 500), effort: EFFORTS.includes(body.effort) ? body.effort : undefined }))
      } catch (e) {
        app.error(`read-plate failed: ${e.message}`)
        res.status(502).json({ error: e.message })
      }
    })

    router.get('/timings', (req, res) => res.json({ version: VERSION, steps: timings.summary() }))

    // ----- Google Drive connection -----
    const ready = (res) => {
      if (!drive || !manuals) { res.status(503).json({ error: 'The plugin is not started' }); return false }
      return true
    }
    const fail = (res, e) => res.status(e.status || 500).json({ error: e.message })

    // Photos for maintenance log notes (see media.js). Reading needs a
    // read-only login, like the tracker itself; storing needs read/write.
    router.get('/media/:id', (req, res) => {
      const f = media && media.file(req.params.id)
      if (!f) return res.status(404).json({ error: 'Not found' })
      res.set('Cache-Control', 'private, max-age=31536000, immutable')
      res.type('image/jpeg').sendFile(f)
    })
    router.post('/media', async (req, res) => {
      if (!media) return res.status(503).json({ error: 'Plugin not started' })
      try {
        const body = await readJson(req)
        res.status(201).json(media.put(body.image))
      } catch (e) {
        res.status(e.status || 500).json({ error: e.message })
      }
    })

    router.get('/drive', async (req, res) => {
      if (!ready(res)) return
      await drive.checkRclone(req.query && req.query.recheck === '1')
      res.json(drive.status())
    })
    router.post('/drive/connect', async (req, res) => {
      if (!ready(res)) return
      try { res.json(await drive.startAuthorize()) } catch (e) { fail(res, e) }
    })
    router.post('/drive/callback', async (req, res) => {
      if (!ready(res)) return
      try {
        const body = await readJson(req)
        await drive.forwardCallback(body.url)
        res.json({ ok: true })
      } catch (e) { fail(res, Object.assign(e, { status: e.status || 400 })) }
    })
    router.post('/drive/token', async (req, res) => {
      if (!ready(res)) return
      try {
        const body = await readJson(req)
        await drive.saveToken(body.text)
        res.json(drive.status())
      } catch (e) { fail(res, e) }
    })
    router.post('/drive/cancel', (req, res) => { if (ready(res)) { drive.cancelAuthorize(); res.json(drive.status()) } })
    router.post('/drive/disconnect', async (req, res) => {
      if (!ready(res)) return
      try { await drive.disconnect(); res.json(drive.status()) } catch (e) { fail(res, e) }
    })

    // ----- manual search and review -----
    router.get('/manuals', async (req, res) => {
      if (!ready(res)) return
      await drive.checkRclone(req.query && req.query.recheck === '1')
      res.json({ cards: manuals.list(), types: manuals.DOC_TYPES, drive: drive.status() })
    })
    router.post('/manuals/search', async (req, res) => {
      if (!ready(res)) return
      try {
        const body = await readJson(req)
        const e = body.equipment || {}
        if (!e.slug || !e.name) return res.status(400).json({ error: 'equipment slug and name are required' })
        if (!apiKey()) return res.status(503).json({ error: 'No Anthropic API key configured in the plugin settings' })
        res.json(manuals.start(e))
      } catch (e) { fail(res, e) }
    })
    const withCard = (fn) => async (req, res) => {
      if (!ready(res)) return
      const card = manuals.get(req.params.id)
      if (!card) return res.status(404).json({ error: 'No such review card' })
      try { await fn(card, req, res) } catch (e) { app.error(`manuals: ${e.message}`); fail(res, e) }
    }
    router.post('/manuals/:id/retry', withCard(async (card, req, res) => {
      if (!apiKey()) return res.status(503).json({ error: 'No Anthropic API key configured in the plugin settings' })
      if (card.state === 'searching' || card.state === 'drafting') return res.status(409).json({ error: 'This card is busy; wait for it to finish' })
      const body = await readJson(req).catch(() => ({}))
      manuals.retry(card, body.hint); res.json(card)
    }))
    router.post('/manuals/:id/docs/:doc/:action', withCard(async (card, req, res) => {
      const doc = card.docs.find(d => d.id === req.params.doc)
      if (!doc) return res.status(404).json({ error: 'No such document' })
      const body = await readJson(req).catch(() => ({}))
      const ctx = draftContext(body)
      if (req.params.action === 'confirm') await manuals.confirmDoc(card, doc, ctx)
      else if (req.params.action === 'reject') await manuals.rejectDoc(card, doc, ctx)
      else return res.status(400).json({ error: 'action must be confirm or reject' })
      res.json(card)
    }))
    router.post('/manuals/:id/draft', withCard(async (card, req, res) => {
      if (!apiKey()) return res.status(503).json({ error: 'No Anthropic API key configured in the plugin settings' })
      const ctx = draftContext(await readJson(req))
      if (!ctx) return res.status(400).json({ error: 'tasks and items are required' })
      if (!manuals.startDraft(card, ctx)) return res.status(409).json({ error: 'Nothing to draft from: confirm a manual first, and decide every document on the card' })
      res.json(card)
    }))
    router.post('/manuals/:id/drafts/:draft/:action', withCard(async (card, req, res) => {
      const d = (card.drafts || []).find(x => x.id === req.params.draft)
      if (!d) return res.status(404).json({ error: 'No such draft' })
      if (d.status !== 'pending') return res.status(409).json({ error: 'That draft was already decided' })
      const body = await readJson(req).catch(() => ({}))
      if (req.params.action === 'approved') await manuals.draftApproved(card, d, body)
      else if (req.params.action === 'reject') await manuals.draftRejected(card, d)
      else return res.status(400).json({ error: 'action must be approved or reject' })
      res.json(card)
    }))
    router.post('/manuals/:id/lastserviced', withCard(async (card, req, res) => {
      await manuals.setLastServiced(card, (await readJson(req)).date)
      res.json(card)
    }))
    router.post('/manuals/:id/meter', withCard(async (card, req, res) => {
      await manuals.setMeter(card, await readJson(req))
      res.json(card)
    }))
    router.post('/manuals/:id/pdf', withCard(async (card, req, res) => {
      const body = await readJson(req, MAX_PDF_BODY)
      if (!body.pdf) return res.status(400).json({ error: 'pdf is required' })
      await manuals.addPdf(card, body)
      res.json(card)
    }))
    router.delete('/manuals/:id', withCard(async (card, req, res) => { await manuals.dismiss(card); res.json({ ok: true }) }))
  }

  // --- Claude call -------------------------------------------------------

  const TOOL = {
    name: 'record_item',
    description: 'Record the identified item and suggested stowage metadata.',
    input_schema: {
      type: 'object',
      required: ['name', 'quantity', 'is_consumable', 'existing_categories', 'confidence'],
      properties: {
        name: { type: 'string', description: 'Short inventory name, e.g. "Yanmar fuel filter 119802-55810" or "Racor 2010PM-OR 30 micron element". Include brand/model/part no. or size when visible.' },
        manufacturer: { type: ['string', 'null'] },
        part_number: { type: ['string', 'null'], description: 'Exactly as printed on the label. null if not legible — never guess.' },
        serial_number: { type: ['string', 'null'], description: 'Serial number of this unit, exactly as printed. null if there is none or it is not legible — never guess, and never give a part, lot or batch number here.' },
        description: { type: ['string', 'null'], description: 'One or two sentences: what it is, what it fits/is used for, key specs (size, micron, viscosity, voltage…).' },
        quantity: { type: 'integer', minimum: 1, description: 'How many units are in the photo (or the hint says).' },
        is_consumable: { type: 'boolean', description: 'True for things used up and replaced in normal maintenance or use: filters, impellers, anodes, oil, coolant, belts, fuses, zincs, gaskets/O-rings, batteries, sealants, cleaning supplies, food, etc.' },
        expires_at: { type: ['string', 'null'], description: 'YYYY-MM-DD only if an expiry/best-before date is visible or given in the hint.' },
        suggested_restock_target: { type: ['integer', 'null'], description: 'For consumables: a sensible minimum to keep aboard (often the qty used per service × 2). null otherwise.' },
        existing_categories: { type: 'array', items: { type: 'string' }, description: 'Names copied EXACTLY from the provided category list that fit this item.' },
        new_categories: { type: 'array', items: { type: 'string' }, description: 'At most 2 new category names, only if nothing existing fits well. Match the style of existing names.' },
        suggested_location_id: { type: ['string', 'null'], description: 'id from the provided locations, if existing similar items or the hint point to one.' },
        location_reason: { type: ['string', 'null'] },
        duplicate_item_id: { type: ['string', 'null'], description: 'id of an existing inventory item that is the SAME product (same part number or clearly identical). null if unsure.' },
        maintenance_tasks: {
          type: 'array',
          description: 'Maintenance tasks (from the provided list) that consume this item.',
          items: {
            type: 'object',
            required: ['slug', 'qty_per_service'],
            properties: {
              slug: { type: 'string' },
              qty_per_service: { type: 'number' },
              reason: { type: 'string' }
            }
          }
        },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        checks: {
          type: 'array',
          description: 'Things for the owner to know, at most 4, each one short sentence (under 20 words), no repeats. ' +
            'action "verify" only when the owner should look at the item to confirm a value (e.g. a partly obscured part number); ' +
            '"info" for context that needs no action. Empty if nothing needs saying.',
          items: {
            type: 'object',
            required: ['field', 'action', 'note'],
            properties: {
              field: { type: 'string', enum: ITEM_CHECK_FIELDS },
              action: { type: 'string', enum: ['verify', 'info'] },
              note: { type: 'string' }
            }
          }
        }
      }
    }
  }

  async function identify ({ images, hint, categories, tasks, items, locations, roles = [] }) {
    const content = []
    for (const uri of images) {
      const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(String(uri))
      if (!m) throw new Error('images must be base64 data URIs (jpeg/png/webp/gif)')
      content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } })
    }

    const ctx = [
      'You are cataloguing spare parts, consumables and supplies aboard a cruising boat.',
      vesselLine(options.vesselContext ?? DEFAULT_VESSEL),
      'Identify the item in the photo(s) and call record_item.',
      roles.length ? 'The photos, in order: ' + roles.map((r, i) => `${i + 1}. ${r}`).join('; ') + '. Read part numbers from the close-up.' : '',
      hint ? `The owner adds: "${hint}"` : '',
      '',
      'Existing categories (tags):',
      categories.length ? categories.map(c => `- ${c}`).join('\n') : '(none yet)',
      '',
      'Storage locations (id | path):',
      locations.length ? locations.map(l => `${l.id} | ${l.path}`).join('\n') : '(none)',
      '',
      'Existing inventory (id | name | location path):',
      items.length ? items.map(i => `${i.id} | ${i.name} | ${i.location || ''}`).join('\n') : '(empty)',
      '',
      'Maintenance tasks (slug | name | equipment | parts already linked):',
      tasks.length ? tasks.map(t => `${t.slug} | ${t.name} | ${t.equipment || ''} | ${(t.consumables || []).join(', ')}`).join('\n') : '(none)',
      '',
      'Answer ONLY by calling the record_item tool once — no other text.',
      'Rules: prefer existing categories over new ones; never invent part or serial numbers; only link maintenance tasks that would actually use this exact item; suggest a location only when similar items already live there or the hint says so.',
      'Put anything the owner should know in checks, each tied to the field it concerns; keep them short, and use "verify" only when the owner needs to look at the item.'
    ].join('\n')

    content.push({ type: 'text', text: ctx })

    const timer = timings.start('add item', { model: model() })
    let data
    try {
      data = await anthropic({
        model: model(),
        max_tokens: MAX_TOKENS_PHOTO,
        tools: [TOOL],
        // 'auto', not a forced tool: newer models reject tool_choice type
        // "tool"/"any". The prompt asks for record_item only, and a JSON text
        // reply is accepted as a fallback below.
        tool_choice: { type: 'auto' },
        messages: [{ role: 'user', content }]
      })
      timer.add(data.usage)
      timer.end(true)
    } catch (e) { timer.end(false); throw e }
    const block = (data.content || []).find(b => b.type === 'tool_use' && b.name === 'record_item')
    let input = block && block.input
    if (!input) input = jsonFromText((data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n'))
    if (!input) {
      throw new Error(data.stop_reason === 'refusal'
        ? 'Claude declined to identify this photo'
        : 'Claude did not return a structured answer — try again, or fill in the details yourself')
    }
    return sanitize(input, { categories, tasks, items, locations })
  }

  // Drop anything the model referenced that doesn't exist, so the UI never
  // offers a phantom tag, task or location.
  function sanitize (r, { categories, tasks, items, locations }) {
    const catSet = new Map(categories.map(c => [c.toLowerCase(), c]))
    const taskSet = new Set(tasks.map(t => t.slug))
    const itemSet = new Set(items.map(i => i.id))
    const locSet = new Set(locations.map(l => l.id))
    const existing = arr(r.existing_categories).map(c => catSet.get(String(c).toLowerCase())).filter(Boolean)
    const fresh = arr(r.new_categories).map(String).map(s => s.trim()).filter(s => s && !catSet.has(s.toLowerCase())).slice(0, 2)
    return {
      name: String(r.name || '').trim(),
      manufacturer: r.manufacturer || null,
      part_number: r.part_number || null,
      serial_number: typeof r.serial_number === 'string' && r.serial_number.trim() ? r.serial_number.trim() : null,
      description: r.description || null,
      quantity: Number.isInteger(r.quantity) && r.quantity > 0 ? r.quantity : 1,
      is_consumable: !!r.is_consumable,
      expires_at: /^\d{4}-\d{2}-\d{2}$/.test(r.expires_at || '') ? r.expires_at : null,
      suggested_restock_target: Number.isInteger(r.suggested_restock_target) ? r.suggested_restock_target : null,
      existing_categories: [...new Set(existing)],
      new_categories: fresh,
      suggested_location_id: locSet.has(r.suggested_location_id) ? r.suggested_location_id : null,
      location_reason: r.location_reason || null,
      duplicate_item_id: itemSet.has(r.duplicate_item_id) ? r.duplicate_item_id : null,
      maintenance_tasks: arr(r.maintenance_tasks)
        .filter(t => t && taskSet.has(t.slug))
        .map(t => ({ slug: t.slug, qty_per_service: Number(t.qty_per_service) > 0 ? Number(t.qty_per_service) : 1, reason: t.reason || '' })),
      confidence: ['high', 'medium', 'low'].includes(r.confidence) ? r.confidence : 'low',
      checks: cleanChecks(arr(r.checks).concat(typeof r.notes_for_user === 'string' && r.notes_for_user.trim()
        ? [{ field: 'other', action: 'info', note: r.notes_for_user }] : []), ITEM_CHECK_FIELDS)
    }
  }

  // --- Equipment (nameplate) --------------------------------------------

  const NULLABLE_STRING = { type: ['string', 'null'] }
  const NULLABLE_NUMBER = { type: ['number', 'null'] }

  // How serial numbers are usually marked; shared by both prompts.
  const PLATE_GUIDE = 'Serial numbers are usually labelled S/N, SN, Ser. No., Serial No. or No., and may be stamped or engraved into metal, ' +
    'printed on a separate sticker, or handwritten. Model may be labelled Model, Mod., Type or P/N. Copy characters exactly; ' +
    'do not "correct" them. Watch for look-alike characters (1, I and l; 0 and O; 5 and S; 8 and B; 2 and Z): serial numbers often mix ' +
    'letters and digits, so report what is printed, and add a "verify" check naming any character you are unsure of.'

  // Fields read from the plate itself. plate_text comes first so the model
  // transcribes everything before choosing values from it.
  const PLATE_PROPS = {
    plate_text: { type: ['string', 'null'], description: 'Everything printed, stamped or engraved on the nameplate, line by line, exactly as it appears. null if no nameplate is visible.' },
    brand: NULLABLE_STRING,
    model: { type: ['string', 'null'], description: 'Model exactly as on the plate. null if not legible.' },
    serial_number: { type: ['string', 'null'], description: 'Serial number exactly as on the plate. null if not legible. Never invent or complete it.' },
    serial_status: { type: 'string', enum: ['read', 'partly_legible', 'not_on_plate', 'no_nameplate_visible'], description: 'Whether the serial number was read.' },
    part_number: NULLABLE_STRING,
    nameplate_details: { type: ['string', 'null'], description: 'Other ratings on the plate: voltage, current, power, capacity, pressure, date of manufacture.' }
  }
  const PLATE_KEYS = Object.keys(PLATE_PROPS)
  // The first look leaves the full transcription and ratings to the close-up
  // read, so it has less to write and finishes sooner.
  const FIRST_LOOK_KEYS = ['brand', 'model', 'serial_number', 'serial_status']
  const FIRST_LOOK_PROPS = Object.fromEntries(FIRST_LOOK_KEYS.map(k => [k, PLATE_PROPS[k]]))

  // Short, field-specific checks instead of one paragraph of notes, so the app
  // can show a small hint next to the field that needs looking at.
  const CHECK_FIELDS = ['name', 'brand', 'model', 'serial_number', 'part_number', 'purchase_date', 'description', 'other']
  const CHECKS_PROP = {
    type: 'array',
    description: 'Things for the owner to know, at most 4, each one short sentence (under 20 words), no repeats. ' +
      'action "verify" only when the owner should look at the unit to confirm a value (e.g. an ambiguous character in the serial number); ' +
      '"info" for context that needs no action (e.g. where a value was read, or that a date\'s day was assumed). Leave empty if nothing needs saying.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['field', 'action', 'note'],
      properties: {
        field: { type: 'string', enum: CHECK_FIELDS },
        action: { type: 'string', enum: ['verify', 'info'] },
        note: { type: 'string' }
      }
    }
  }

  // Structured-outputs schema: every property is listed in `required` and
  // optional values are nullable, as the API's strict schema mode expects.
  const EQUIPMENT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: FIRST_LOOK_KEYS.concat(['plate_views',
      'name', 'description', 'purchase_date', 'existing_tags', 'new_tags', 'match_equipment_slug',
      'match_reason', 'spare_item_id', 'confidence', 'checks']),
    properties: Object.assign({}, FIRST_LOOK_PROPS, {
      plate_views: {
        type: 'array',
        description: 'Every photo that shows part of the nameplate or label, with the label\'s bounding box in that photo as fractions of its width and height (0 to 1). ' +
          'A label wrapped around a cylinder is often spread over several photos: list each one. Empty if no label is visible.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['photo', 'box_left', 'box_top', 'box_right', 'box_bottom'],
          properties: {
            photo: { type: 'integer', description: 'Photo number, 1 = first.' },
            box_left: { type: 'number' },
            box_top: { type: 'number' },
            box_right: { type: 'number' },
            box_bottom: { type: 'number' }
          }
        }
      },
      name: { type: 'string', description: 'Short equipment name in the style of the existing list, e.g. "Water heater" or "Bilge pump, aft".' },
      description: { type: ['string', 'null'], description: 'One or two sentences: what it is and which system aboard it belongs to.' },
      purchase_date: { type: ['string', 'null'], description: 'Install or purchase date as YYYY-MM-DD, from the owner\'s note or from a date written or marked on the unit itself ' +
        '(e.g. "Installed June \'25" gives 2025-06-01). Use the 1st when only the month is given and add an "info" check saying so. null if neither gives one.' },
      existing_tags: { type: 'array', items: { type: 'string' }, description: 'Tags copied exactly from the provided tag list that fit.' },
      new_tags: { type: 'array', items: { type: 'string' }, description: 'At most 2 new tags, only if nothing existing fits.' },
      match_equipment_slug: { type: ['string', 'null'], description: 'slug of an existing equipment record that is this same unit or model (same brand and model). null if none.' },
      match_reason: NULLABLE_STRING,
      spare_item_id: { type: ['string', 'null'], description: 'id of an existing inventory item that is this same product, if one exists. null if none.' },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
      checks: CHECKS_PROP
    })
  }

  const PLATE_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: PLATE_KEYS.concat(['checks']),
    properties: Object.assign({}, PLATE_PROPS, { checks: CHECKS_PROP })
  }

  async function identifyEquipment ({ images, hint, equipment, tags, items, roles, effort }) {
    const content = imageBlocks(images)
    const order = images.map((_, i) => `Photo ${i + 1}: ${roles[i] || 'another view'}`).join('\n')
    const ctx = [
      'You are recording installed equipment aboard a cruising boat for its maintenance tracker.',
      vesselLine(options.vesselContext ?? DEFAULT_VESSEL),
      'The photos, in order:',
      order,
      'Say what the equipment is, where its nameplate or label is, and whether it is already recorded. A separate close-up read transcribes the plate, ' +
        'so don\'t write it out: give only the brand, model and serial number, and leave checks about hard-to-read characters to that read.',
      PLATE_GUIDE,
      'The label may wrap around the unit, with different fields visible in different photos: combine them. ' +
        'List every photo showing part of the label in plate_views, with its box, so close-ups can be cut from the full-size photos for a second read.',
      'Also look for dates written or marked on the unit, such as an install date in marker pen.',
      hint ? `The owner adds: "${hint}"` : '',
      '',
      'Equipment already recorded (slug | name | brand | model | serial number):',
      equipment.length
        ? equipment.map(e => `${e.slug} | ${e.name} | ${e.brand || ''} | ${e.model || ''} | ${e.serial_number || ''}`).join('\n')
        : '(none)',
      '',
      'Equipment tags in use:',
      tags.length ? tags.map(t => `- ${t}`).join('\n') : '(none yet)',
      '',
      'Spare parts and supplies in inventory (id | name):',
      items.length ? items.map(i => `${i.id} | ${i.name}`).join('\n') : '(empty)',
      '',
      'Rules: never invent a model or serial number. ' +
        'Only set match_equipment_slug when an existing record is clearly the same brand and model. ' +
        'Only set spare_item_id when an inventory item is clearly the same product. Prefer existing tags.'
    ].join('\n')
    content.push({ type: 'text', text: ctx })

    const { obj: r, timing } = await claudeJson({ step: 'first look', content, schema: EQUIPMENT_SCHEMA, maxTokens: MAX_TOKENS_EQUIPMENT, model: model(), effort })
    const out = sanitizeEquipment(r, { equipment, tags, items, photos: images.length })
    out.elapsed_ms = timing.ms
    out.output_tokens = timing.output_tokens
    app.debug(`identify-equipment: ${model()} in ${out.elapsed_ms} ms`)
    return out
  }

  async function readPlate ({ images, hint, effort = 'high' }) {
    const content = imageBlocks(images)
    content.push({
      type: 'text',
      text: [
        images.length > 1
          ? `These ${images.length} images are close-ups of the same equipment nameplate or label aboard a boat, for example different sides of a label wrapped around a cylinder. ` +
            'Each may show only part of it. Combine them into one transcription (plate_text), then fill in the fields, taking each from the image where it is clearest.'
          : 'This is a close-up of an equipment nameplate aboard a boat. Transcribe the plate in full (plate_text), then fill in the fields from it.',
        PLATE_GUIDE,
        hint ? `The owner adds: "${hint}"` : ''
      ].join('\n')
    })
    const { obj: r, timing } = await claudeJson({ step: 'nameplate close-up', content, schema: PLATE_SCHEMA, maxTokens: MAX_TOKENS_PHOTO, model: carefulModel(), effort })
    const out = plateFields(r)
    out.checks = cleanChecks(r.checks)
    out.elapsed_ms = timing.ms
    out.output_tokens = timing.output_tokens
    app.debug(`read-plate: ${carefulModel()} in ${out.elapsed_ms} ms`)
    return out
  }

  function plateFields (r) {
    return {
      plate_text: str(r.plate_text),
      brand: str(r.brand),
      model: str(r.model),
      serial_number: str(r.serial_number),
      serial_status: ['read', 'partly_legible', 'not_on_plate', 'no_nameplate_visible'].includes(r.serial_status)
        ? r.serial_status : (str(r.serial_number) ? 'read' : 'partly_legible'),
      part_number: str(r.part_number),
      nameplate_details: str(r.nameplate_details)
    }
  }

  function sanitizeEquipment (r, { equipment, tags, items, photos }) {
    const eqSet = new Set(equipment.map(e => e.slug))
    const itemSet = new Set(items.map(i => String(i.id)))
    const tagMap = new Map(tags.map(t => [t.toLowerCase(), t]))
    const existing = arr(r.existing_tags).map(t => tagMap.get(String(t).toLowerCase())).filter(Boolean)
    const fresh = arr(r.new_tags).map(String).map(t => t.trim()).filter(t => t && !tagMap.has(t.toLowerCase())).slice(0, 2)
    // Keep views that name a real photo, one per photo; a box that isn't a
    // sensible rectangle inside the photo is dropped (the whole photo is used).
    const seen = new Set()
    const views = arr(r.plate_views).filter(v => {
      const ok = v && Number.isInteger(v.photo) && v.photo >= 1 && v.photo <= photos && !seen.has(v.photo)
      if (ok) seen.add(v.photo)
      return ok
    }).slice(0, MAX_IMAGES).map(v => {
      const b = [v.box_left, v.box_top, v.box_right, v.box_bottom].map(Number)
      const boxOk = b.every(x => Number.isFinite(x) && x >= 0 && x <= 1) && b[2] - b[0] > 0.02 && b[3] - b[1] > 0.02
      return { photo: v.photo, box: boxOk ? { left: b[0], top: b[1], right: b[2], bottom: b[3] } : null }
    })
    return Object.assign(plateFields(r), {
      plate_views: views,
      name: str(r.name) || '',
      description: str(r.description),
      purchase_date: /^\d{4}-\d{2}-\d{2}$/.test(r.purchase_date || '') ? r.purchase_date : null,
      existing_tags: [...new Set(existing)],
      new_tags: fresh,
      match_equipment_slug: eqSet.has(r.match_equipment_slug) ? r.match_equipment_slug : null,
      match_reason: str(r.match_reason),
      spare_item_id: itemSet.has(String(r.spare_item_id)) ? String(r.spare_item_id) : null,
      confidence: ['high', 'medium', 'low'].includes(r.confidence) ? r.confidence : 'low',
      checks: cleanChecks(r.checks)
    })
  }

  function cleanChecks (list, fields = CHECK_FIELDS) {
    const seen = new Set()
    return arr(list).filter(c => c && typeof c.note === 'string' && c.note.trim()).map(c => ({
      field: fields.includes(c.field) ? c.field : 'other',
      action: c.action === 'verify' ? 'verify' : 'info',
      note: clip(c.note, 200)
    })).filter(c => { const k = c.field + '|' + c.note.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true }).slice(0, 6)
  }

  function imageBlocks (images) {
    return images.map(uri => {
      const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(String(uri))
      if (!m) throw new Error('images must be base64 data URIs (jpeg/png/webp/gif)')
      return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } }
    })
  }

  /**
   * Ask Claude for a JSON object matching `schema`, using structured outputs
   * (output_config.format). If the API or model refuses that parameter, ask
   * again with the schema in the prompt and take the JSON from the text.
   */
  async function claudeJson ({ step, ...call }) {
    const timer = timings.start(step, { model: call.model || model(), effort: call.effort })
    try {
      const obj = await askJson(call, timer)
      return { obj, timing: timer.end(true) }
    } catch (e) { timer.end(false); throw e }
  }
  async function askJson ({ content, schema, maxTokens, model: useModel, effort }, timer) {
    const base = { model: useModel || model(), max_tokens: maxTokens, messages: [{ role: 'user', content }] }
    let data
    try {
      data = await anthropic({ ...base, output_config: { ...(effort ? { effort } : {}), format: { type: 'json_schema', schema } } })
    } catch (e) {
      if (!(e.status === 400 && /output_config|format|schema/i.test(e.message))) throw e
      app.debug(`structured outputs refused (${e.message}); falling back to a JSON prompt`)
      const fallback = content.concat({
        type: 'text',
        text: 'Reply with only one JSON object, no other text, matching this JSON schema:\n' + JSON.stringify(schema)
      })
      data = await anthropic({ ...base, messages: [{ role: 'user', content: fallback }] })
    }
    timer.add(data.usage)
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    const obj = parseJsonObject(text)
    if (!obj) {
      // Log enough to tell a cut-off answer from a refusal or a format problem.
      const u = data.usage || {}
      app.error(`no structured answer from ${base.model}: stop_reason=${data.stop_reason}, ` +
        `input_tokens=${u.input_tokens}, output_tokens=${u.output_tokens}/${maxTokens}, reply starts: ${JSON.stringify(text.slice(0, 300))}`)
      if (data.stop_reason === 'max_tokens') {
        throw new Error(`Claude's answer was cut off at the ${maxTokens}-token limit — try again with fewer photos, or fill in the details yourself`)
      }
      if (data.stop_reason === 'refusal') throw new Error('Claude declined to read these photos')
      throw new Error(`Claude did not return a structured answer (stopped: ${data.stop_reason}) — try again, or fill in the details yourself`)
    }
    return obj
  }

  // Upload a PDF to Anthropic's Files API; returns the file ID.
  async function uploadFile (buf, name) {
    const form = new FormData()
    form.append('file', new Blob([buf], { type: 'application/pdf' }), name)
    const res = await fetch('https://api.anthropic.com/v1/files', {
      method: 'POST',
      headers: { 'x-api-key': apiKey(), 'anthropic-version': '2023-06-01' },
      body: form
    })
    const text = await res.text()
    if (!res.ok) {
      let msg = text
      try { msg = JSON.parse(text).error.message } catch (_) {}
      throw new Error(`Files API ${res.status}: ${String(msg).slice(0, 200)}`)
    }
    return JSON.parse(text).id
  }

  async function anthropic (payload) {
    try {
      return await anthropicOnce(payload)
    } catch (e) {
      // An older model may not know the effort setting; do without it.
      const oc = payload.output_config
      if (!(oc && oc.effort && e.status === 400 && /effort/i.test(e.message))) throw e
      const { effort, ...others } = oc
      const { output_config: _, ...rest } = payload
      return anthropicOnce(Object.keys(others).length ? { ...rest, output_config: others } : rest)
    }
  }
  async function anthropicOnce (payload) {
    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey(),
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(payload)
    })
    const text = await res.text()
    if (!res.ok) {
      let msg = text
      try { msg = JSON.parse(text).error.message } catch (_) {}
      throw Object.assign(new Error(`Anthropic API ${res.status}: ${String(msg).slice(0, 300)}`), { status: res.status })
    }
    return JSON.parse(text)
  }

  return plugin
}

function arr (v) { return Array.isArray(v) ? v : [] }
// The tracker's tasks and the inventory, sent by the app for drafting.
function draftContext (body) {
  if (!body || !Array.isArray(body.tasks) || !Array.isArray(body.items)) return null
  return {
    tasks: body.tasks.slice(0, 2000).map(t => ({ slug: String(t.slug), name: String(t.name || ''), equipment_slug: t.equipment_slug || null, interval: t.interval || '' })),
    items: body.items.slice(0, 2000).map(i => ({ id: String(i.id), name: String(i.name || '') })),
    hour_paths: (Array.isArray(body.hour_paths) ? body.hour_paths : []).filter(p => typeof p === 'string' && /^[\w.:-]{1,200}$/.test(p)).slice(0, 100),
    purchase_date: /^\d{4}-\d{2}-\d{2}$/.test(body.purchase_date || '') ? body.purchase_date : null
  }
}
function clampInt (v, lo, hi, dflt) { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt }
function str (v) { return typeof v === 'string' && v.trim() ? v.trim() : null }

/** Pull the first JSON object out of a text reply (fenced or bare). */
function jsonFromText (text) {
  if (!text) return null
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const candidate = fenced ? fenced[1] : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try {
    const o = JSON.parse(candidate)
    return o && typeof o === 'object' && typeof o.name === 'string' ? o : null
  } catch (_) { return null }
}

/** Parse a whole-text JSON object, or the first one inside fenced or bare text. */
function parseJsonObject (text) {
  if (!text) return null
  try {
    const o = JSON.parse(text)
    if (o && typeof o === 'object' && !Array.isArray(o)) return o
  } catch (_) {}
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const candidate = fenced ? fenced[1] : text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  try {
    const o = JSON.parse(candidate)
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null
  } catch (_) { return null }
}

/**
 * Read a JSON body ourselves. The webapp posts with a vendor content type so
 * any upstream express.json() (small default limit) leaves the stream alone;
 * photos make these requests a few MB.
 */
function readJson (req, limit = MAX_BODY) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length) {
    return Promise.resolve(req.body)
  }
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > limit) {
        reject(Object.assign(new Error('Request too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch (e) { reject(new Error('Invalid JSON')) }
    })
    req.on('error', reject)
  })
}
