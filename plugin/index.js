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
 *   GET  /status    -> { configured, model }
 *   POST /identify  -> structured suggestion for one item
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
