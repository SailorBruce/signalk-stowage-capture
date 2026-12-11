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
 */

const DEFAULT_MODEL = 'claude-sonnet-5-5'
const DEFAULT_VESSEL = 'Outbound 44 sailboat "Toodle-oo": Yanmar 4JH3-TE main engine with KM4A gearbox, NextWave generator, watermaker, two DC fridges, Espar heater, windlass, Tohatsu 20 HP dinghy outboard.'
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const MAX_BODY = 25 * 1024 * 1024
const MAX_IMAGES = 4

module.exports = function (app) {
  const plugin = {
    id: 'signalk-stowage-capture',
    name: 'Stowage Capture',
    description: 'Photo → identify → stow: add items to Stowage Management from your phone camera'
  }

  let options = {}

  plugin.schema = {
    type: 'object',
    properties: {
      anthropicApiKey: {
        type: 'string',
        title: 'Anthropic API key',
        description: 'Used server-side only, to identify items from photos. Leave blank to use the ANTHROPIC_API_KEY environment variable. Without a key the app still works, but you type the details yourself.'
      },
      model: {
        type: 'string',
        title: 'Claude model',
        default: DEFAULT_MODEL,
        description: 'claude-sonnet-5-5 reads part numbers well; claude-haiku-5-5 is cheaper and faster.'
      },
      vesselContext: {
        type: 'string',
        title: 'About the boat',
        default: DEFAULT_VESSEL,
        description: 'Gives Claude context so it can tell which engine/system a part belongs to.'
      },
      consumableCategory: {
        type: 'string',
        title: 'Consumable tag name',
        default: 'Consumable',
        description: 'Stowage category applied to items marked as consumables (created if missing).'
      }
    }
  }

  // Mask the key in the Signal K admin UI.
  plugin.uiSchema = { anthropicApiKey: { 'ui:widget': 'password' } }

  plugin.start = function (opts) {
    options = opts || {}
    app.setPluginStatus(apiKey() ? `Ready (${model()})` : 'Running — no API key, manual entry only')
  }

  plugin.stop = function () {}

  function apiKey () {
    return (options.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '').trim()
  }
  function model () {
    return (options.model || DEFAULT_MODEL).trim()
  }

  plugin.registerWithRouter = function (router) {
    router.get('/status', (req, res) => {
      res.json({
        configured: !!apiKey(),
        model: model(),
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
          locations: arr(body.locations).slice(0, 500)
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
          items: arr(body.items).slice(0, 1000)
        })
        res.json(result)
      } catch (e) {
        app.error(`identify-equipment failed: ${e.message}`)
        res.status(502).json({ error: e.message })
      }
    })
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
        notes_for_user: { type: ['string', 'null'], description: 'Anything the person should double-check, e.g. "part number partly obscured".' }
      }
    }
  }

  async function identify ({ images, hint, categories, tasks, items, locations }) {
    const content = []
    for (const uri of images) {
      const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/s.exec(String(uri))
      if (!m) throw new Error('images must be base64 data URIs (jpeg/png/webp/gif)')
      content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } })
    }

    const ctx = [
      'You are cataloguing spare parts, consumables and supplies aboard a cruising boat.',
      `About the boat: ${options.vesselContext ?? DEFAULT_VESSEL}`,
      'Identify the item in the photo(s) and call record_item.',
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
      'Rules: prefer existing categories over new ones; never invent part numbers; only link maintenance tasks that would actually use this exact item; suggest a location only when similar items already live there or the hint says so.'
    ].join('\n')

    content.push({ type: 'text', text: ctx })

    const res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey(),
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: model(),
        max_tokens: 2000,
        tools: [TOOL],
        // 'auto', not a forced tool: newer models reject tool_choice type
        // "tool"/"any". The prompt asks for record_item only, and a JSON text
        // reply is accepted as a fallback below.
        tool_choice: { type: 'auto' },
        messages: [{ role: 'user', content }]
      })
    })
    const text = await res.text()
    if (!res.ok) {
      let msg = text
      try { msg = JSON.parse(text).error.message } catch (_) {}
      throw new Error(`Anthropic API ${res.status}: ${String(msg).slice(0, 300)}`)
    }
    const data = JSON.parse(text)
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
      notes_for_user: r.notes_for_user || null
    }
  }

  // --- Equipment (nameplate) --------------------------------------------

  const NULLABLE_STRING = { type: ['string', 'null'] }

  // Structured-outputs schema: every property is listed in `required` and
  // optional values are nullable, as the API's strict schema mode expects.
  const EQUIPMENT_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'brand', 'model', 'serial_number', 'part_number', 'nameplate_details',
      'description', 'purchase_date', 'existing_tags', 'new_tags', 'match_equipment_slug',
      'match_reason', 'spare_item_id', 'confidence', 'notes_for_user'],
    properties: {
      name: { type: 'string', description: 'Short equipment name in the style of the existing list, e.g. "Water heater" or "Bilge pump, aft".' },
      brand: NULLABLE_STRING,
      model: { type: ['string', 'null'], description: 'Model exactly as printed on the nameplate. null if not legible.' },
      serial_number: { type: ['string', 'null'], description: 'Serial number exactly as printed. null if not legible. Never guess or complete it.' },
      part_number: NULLABLE_STRING,
      nameplate_details: { type: ['string', 'null'], description: 'Other ratings printed on the plate: voltage, current, power, capacity, pressure, date of manufacture.' },
      description: { type: ['string', 'null'], description: 'One or two sentences: what it is and which system aboard it belongs to.' },
      purchase_date: { type: ['string', 'null'], description: 'YYYY-MM-DD only if the owner\'s note gives a purchase or install date.' },
      existing_tags: { type: 'array', items: { type: 'string' }, description: 'Tags copied exactly from the provided tag list that fit.' },
      new_tags: { type: 'array', items: { type: 'string' }, description: 'At most 2 new tags, only if nothing existing fits.' },
      match_equipment_slug: { type: ['string', 'null'], description: 'slug of an existing equipment record that is this same unit or model (same brand and model). null if none.' },
      match_reason: NULLABLE_STRING,
      spare_item_id: { type: ['string', 'null'], description: 'id of an existing inventory item that is this same product, if one exists. null if none.' },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
      notes_for_user: { type: ['string', 'null'], description: 'Anything to double-check, e.g. "last two digits of the serial number are worn".' }
    }
  }

  async function identifyEquipment ({ images, hint, equipment, tags, items }) {
    const content = imageBlocks(images)
    const ctx = [
      'You are recording installed equipment aboard a cruising boat for its maintenance tracker.',
      `About the boat: ${options.vesselContext ?? DEFAULT_VESSEL}`,
      'Read the device and its nameplate in the photo(s) and fill in the fields.',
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
      'Rules: copy model and serial number exactly as printed and use null when not legible; never invent them. ' +
        'Only set match_equipment_slug when an existing record is clearly the same brand and model. ' +
        'Only set spare_item_id when an inventory item is clearly the same product. Prefer existing tags.'
    ].join('\n')
    content.push({ type: 'text', text: ctx })

    const r = await claudeJson({ content, schema: EQUIPMENT_SCHEMA, maxTokens: 1500 })
    return sanitizeEquipment(r, { equipment, tags, items })
  }

  function sanitizeEquipment (r, { equipment, tags, items }) {
    const eqSet = new Set(equipment.map(e => e.slug))
    const itemSet = new Set(items.map(i => String(i.id)))
    const tagMap = new Map(tags.map(t => [t.toLowerCase(), t]))
    const s = v => (typeof v === 'string' && v.trim() ? v.trim() : null)
    const existing = arr(r.existing_tags).map(t => tagMap.get(String(t).toLowerCase())).filter(Boolean)
    const fresh = arr(r.new_tags).map(String).map(t => t.trim()).filter(t => t && !tagMap.has(t.toLowerCase())).slice(0, 2)
    return {
      name: s(r.name) || '',
      brand: s(r.brand),
      model: s(r.model),
      serial_number: s(r.serial_number),
      part_number: s(r.part_number),
      nameplate_details: s(r.nameplate_details),
      description: s(r.description),
      purchase_date: /^\d{4}-\d{2}-\d{2}$/.test(r.purchase_date || '') ? r.purchase_date : null,
      existing_tags: [...new Set(existing)],
      new_tags: fresh,
      match_equipment_slug: eqSet.has(r.match_equipment_slug) ? r.match_equipment_slug : null,
      match_reason: s(r.match_reason),
      spare_item_id: itemSet.has(String(r.spare_item_id)) ? String(r.spare_item_id) : null,
      confidence: ['high', 'medium', 'low'].includes(r.confidence) ? r.confidence : 'low',
      notes_for_user: s(r.notes_for_user)
    }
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
  async function claudeJson ({ content, schema, maxTokens }) {
    const base = { model: model(), max_tokens: maxTokens, messages: [{ role: 'user', content }] }
    let data
    try {
      data = await anthropic({ ...base, output_config: { format: { type: 'json_schema', schema } } })
    } catch (e) {
      if (!(e.status === 400 && /output_config|format|schema/i.test(e.message))) throw e
      app.debug(`structured outputs refused (${e.message}); falling back to a JSON prompt`)
      const fallback = content.concat({
        type: 'text',
        text: 'Reply with only one JSON object, no other text, matching this JSON schema:\n' + JSON.stringify(schema)
      })
      data = await anthropic({ ...base, messages: [{ role: 'user', content: fallback }] })
    }
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    const obj = parseJsonObject(text)
    if (!obj) {
      throw new Error(data.stop_reason === 'refusal'
        ? 'Claude declined to read this photo'
        : 'Claude did not return a structured answer — try again, or fill in the details yourself')
    }
    return obj
  }

  async function anthropic (payload) {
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
function readJson (req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && Object.keys(req.body).length) {
    return Promise.resolve(req.body)
  }
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) {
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
