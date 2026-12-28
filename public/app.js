/* Stowage Capture — photo → location → confirm → save into signalk-stowage-mgmt.
 * Plain browser JS, no build step. All API calls are same-origin and ride the
 * Signal K session cookie, like stowage-mgmt's and the maintenance tracker's
 * own webapps. */
(function () {
  'use strict'

  var CAPTURE = '/plugins/signalk-stowage-capture'
  var README = 'https://github.com/SailorBruce/signalk-stowage-capture'
  var STOWAGE = '/plugins/signalk-stowage-mgmt'
  var TRACKER = '/plugins/signalk-advanced-maintenance-tracker/api'
  var PLATE_EDGE = 2576 // px, long edge for nameplate close-ups (the most Claude uses)
  var AI_EDGE = 1568 // px, long edge sent to Claude and stored as attachment
  var THUMB = 400 // px, square thumbnail
  var MAX_PHOTOS = 4

  var $app = document.getElementById('app')
  var S = freshState()

  function freshState (keep) {
    keep = keep || {}
    return {
      step: 'loading',
      status: keep.status || null,
      locations: keep.locations || [],
      sites: keep.sites || [],
      categories: keep.categories || [],
      items: keep.items || [],
      tasks: keep.tasks === undefined ? null : keep.tasks,
      equipment: keep.equipment === undefined ? null : keep.equipment,
      kind: keep.kind || 'item', // 'item' or 'equipment'
      // Which companion plugins answered when the app loaded (kept across
      // Start over): stowageMissing is 'missing' (not installed) or 'down';
      // trackerDenied means the tracker refused this login (it is admin-only).
      stowageMissing: keep.stowageMissing || false,
      trackerDenied: keep.trackerDenied || false,
      trackerMissing: keep.trackerMissing || false,
      who: keep.who || null,
      eqForm: null,
      photos: [],
      hint: '',
      ai: { state: 'idle', result: null, error: null },
      locId: keep.locId || null,
      locQuery: '',
      locOpen: {}, // expanded nodes in the location tree; empty, so each capture starts collapsed
      newLoc: null,
      form: null,
      log: [],
      saved: null,
      busy: false
    }
  }

  // ---------- utilities ----------
  function esc (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    })
  }
  function toast (msg) {
    var t = document.getElementById('toast')
    t.textContent = msg; t.hidden = false
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true }, 3500)
  }
  function lsGet (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d } catch (e) { return d } }
  function lsSet (k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch (e) {} }
  function today () { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) }
  function pad (n) { return n < 10 ? '0' + n : '' + n }
  function intOrNull (v) { var n = parseInt(v, 10); return isNaN(n) ? null : n }
  function numOrNull (v) { if (v === '' || v == null) return null; var n = Number(v); return isNaN(n) ? null : n }

  function HttpError (status, msg) { this.status = status; this.message = msg }
  HttpError.prototype = Object.create(Error.prototype)

  function api (method, url, body, opts) {
    opts = opts || {}
    var init = { method: method, credentials: 'same-origin', headers: opts.headers || {} }
    if (body !== undefined) {
      if (opts.raw) { init.body = body } else {
        init.headers['Content-Type'] = opts.contentType || 'application/json'
        init.body = JSON.stringify(body)
      }
    }
    return fetch(url, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null
        try { data = text ? JSON.parse(text) : null } catch (e) { data = text }
        if (!res.ok) {
          var m = data && data.error ? (data.error.message || data.error) : (typeof data === 'string' ? data : '')
          throw new HttpError(res.status, (m || ('HTTP ' + res.status)).toString().slice(0, 300))
        }
        return data
      })
    })
  }
  function isAuth (e) { return e && (e.status === 401 || e.status === 403) }

  // ---------- data ----------
  function locPath (id) {
    var byId = S._locById || {}
    var parts = []; var guard = 0
    var l = byId[id]
    while (l && guard++ < 20) { parts.unshift(l.name); l = byId[l.parent_id] }
    return parts.join(' › ')
  }
  function indexLocations () {
    S._locById = {}
    S.locations.forEach(function (l) { S._locById[l.id] = l })
    S.locations.forEach(function (l) { l._path = locPath(l.id) })
    S.locations.sort(function (a, b) { return a._path.localeCompare(b._path) })
    // Children of each location, for the tree. A location whose parent is
    // missing is shown at the top level rather than lost.
    S._kids = {}; S._roots = []
    S.locations.forEach(function (l) {
      if (l.parent_id && S._locById[l.parent_id]) (S._kids[l.parent_id] = S._kids[l.parent_id] || []).push(l)
      else S._roots.push(l)
    })
  }
  // Stowage Management 1.4 can split inventory between sites (boat, shed, …).
  // Group the tree by site only when there is more than one.
  function multiSite () { return S.sites && S.sites.length > 1 }
  function vesselSiteId () {
    var v = (S.sites || []).filter(function (x) { return x.is_vessel })[0] || (S.sites || [])[0]
    return v ? v.id : null
  }
  function itemLocText (it) {
    if (it.placements && it.placements.length) {
      return it.placements.map(function (p) { return locPath(p.location_id) + ' (' + p.quantity + ')' }).join('; ')
    }
    return it.location_id ? locPath(it.location_id) : ''
  }
  function catByName (name) {
    var n = String(name).toLowerCase()
    for (var i = 0; i < S.categories.length; i++) if (S.categories[i].name.toLowerCase() === n) return S.categories[i]
    return null
  }

  // The tracker's routes are admin-only, while Stowage Management 1.4.1 lets
  // Read/Write users in. A signed-in non-admin then gets 401/403 from the
  // tracker only: carry on without it. (Not signed in at all, the Stowage
  // Management calls fail too and bring up the sign-in screen.)
  function trackerDown (e) {
    S.trackerDenied = isAuth(e)
    S.trackerMissing = !!(e && e.status === 404)
    if (S.trackerDenied && !S.who) {
      // Who is signed in, to say so on the Add equipment tab.
      api('GET', '/skServer/loginStatus').then(function (r) { S.who = r || null; if (S.step === 'capture') rerender() }, function () {})
    }
    return null
  }

  function loadTasks () {
    var all = []
    function page (n) {
      return api('GET', TRACKER + '/tasks?pageSize=200&page=' + n).then(function (r) {
        var data = (r && r.data) || []
        all = all.concat(data)
        if (r && r.total > all.length && data.length) return page(n + 1)
        return all.filter(function (t) { return !t.is_archived })
      })
    }
    return page(1).catch(trackerDown)
  }

  // Tracker equipment list; null when the tracker isn't reachable, which hides
  // the Add equipment choice.
  function loadEquipment () {
    var all = []
    function page (n) {
      return api('GET', TRACKER + '/equipment?pageSize=200&page=' + n).then(function (r) {
        var data = (r && r.data) || []
        all = all.concat(data)
        if (r && r.total > all.length && data.length) return page(n + 1)
        return all
      })
    }
    return page(1).catch(trackerDown)
  }

  // Sites exist from Stowage Management 1.4.0; older versions have no route.
  function loadSites () {
    return api('GET', STOWAGE + '/sites').then(function (v) { return Array.isArray(v) ? v : [] }, function () { return [] })
  }

  // Stowage Management is recommended, not required: without it the app still
  // adds equipment. A sign-in problem still goes to the sign-in screen.
  function stowageDown (e) {
    if (isAuth(e)) throw e
    S.stowageMissing = e && e.status === 404 ? 'missing' : 'down'
    return []
  }

  function loadAll () {
    S.stowageMissing = false
    return Promise.all([
      api('GET', CAPTURE + '/status').catch(function (e) { if (isAuth(e)) throw e; return { configured: false, consumableCategory: 'Consumable', missing: true } }),
      api('GET', STOWAGE + '/locations').catch(stowageDown),
      api('GET', STOWAGE + '/categories').catch(stowageDown),
      api('GET', STOWAGE + '/items').catch(stowageDown),
      loadTasks(),
      loadEquipment(),
      loadSites()
    ]).then(function (r) {
      S._lastRefresh = Date.now()
      S.status = r[0]; S.locations = r[1] || []; S.categories = r[2] || []; S.items = r[3] || []; S.tasks = r[4]
      S.equipment = r[5]; S.sites = r[6]
      indexLocations()
    })
  }

  // Reload what a capture depends on. Locations can be moved, renamed or
  // deleted, and quantities change, in Stowage Management while this app sits
  // open on the phone. Each list keeps its last copy if its reload fails.
  function refreshInventory () {
    S._lastRefresh = Date.now()
    function keep (p, set) { return p.then(function (v) { if (v) set(v) }, function () {}) }
    return Promise.all([
      keep(api('GET', STOWAGE + '/locations'), function (v) { if (Array.isArray(v)) S.locations = v }),
      keep(api('GET', STOWAGE + '/categories'), function (v) { if (Array.isArray(v)) S.categories = v }),
      keep(api('GET', STOWAGE + '/items'), function (v) { if (Array.isArray(v)) S.items = v }),
      keep(loadTasks(), function (v) { S.tasks = v }),
      keep(loadEquipment(), function (v) { S.equipment = v }),
      keep(loadSites(), function (v) { S.sites = v })
    ]).then(function () {
      indexLocations()
      if (S.locId && !S._locById[S.locId]) S.locId = null // the picked location was deleted
    })
  }

  // For Add equipment the reload starts with the first photo, so it is usually
  // done by the time Next is tapped. Reuse it if it is less than a minute old.
  var early = null
  function refreshEarly () { if (!early || Date.now() - early.at > 60000) early = { at: Date.now(), done: refreshInventory() } }
  function recentInventory () {
    var e = early; early = null
    if (!e || Date.now() - e.at >= 60000) return refreshInventory()
    // The equipment list is small and decides "you already have this": always
    // take it fresh, so a record deleted a moment ago isn't matched.
    return e.done.then(loadEquipment).then(function (v) { if (v) S.equipment = v })
  }

  // Coming back to the app after a while (it is often left open on the phone):
  // refresh in the background, and redraw only on screens nothing is typed on.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || !S.locations) return
    if (Date.now() - (S._lastRefresh || 0) < 2 * 60 * 1000) return
    refreshInventory().then(function () { if (S.step === 'capture' || S.step === 'location') rerender() })
  })

  function equipmentTags () {
    var seen = {}; var out = []
    ;(S.equipment || []).forEach(function (e) {
      ;(e.tags || []).forEach(function (t) { var k = t.toLowerCase(); if (!seen[k]) { seen[k] = 1; out.push(t) } })
    })
    return out.sort(function (a, b) { return a.localeCompare(b) })
  }
  function eqBySlug (slug) { return (S.equipment || []).filter(function (e) { return e.slug === slug })[0] || null }

  function start () {
    loadAll().then(function () {
      if (S.stowageMissing && !S.equipment && !S.trackerDenied) {
        // Neither companion plugin can be used: nothing to add things to.
        S.step = 'error'; S.fatal = null; render(); return
      }
      if (S.stowageMissing) S.kind = 'equipment'
      S.step = 'capture'; render()
    }).catch(function (e) {
      if (isAuth(e)) { S.step = 'login'; render(); return }
      S.step = 'error'; S.fatal = e.message; render()
    })
  }

  // ---------- images ----------
  function loadImage (file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file)
      var img = new Image()
      img.onload = function () { resolve({ img: img, url: url }) }
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not read that image')) }
      img.src = url
    })
  }
  function scaled (img, edge) {
    var w = img.naturalWidth, h = img.naturalHeight
    var k = Math.min(1, edge / Math.max(w, h))
    var c = document.createElement('canvas')
    c.width = Math.round(w * k); c.height = Math.round(h * k)
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL('image/jpeg', 0.85)
  }
  function squareThumb (uri) {
    return new Promise(function (resolve) {
      var img = new Image()
      img.onload = function () {
        var s = Math.min(img.naturalWidth, img.naturalHeight)
        var c = document.createElement('canvas'); c.width = c.height = THUMB
        c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, THUMB, THUMB)
        resolve(c.toDataURL('image/jpeg', 0.85))
      }
      img.src = uri
    })
  }
  function dataUriToBlob (uri) {
    var parts = uri.split(','); var mime = /data:([^;]+)/.exec(parts[0])[1]
    var bin = atob(parts[1]); var arr = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    return new Blob([arr], { type: mime })
  }
  function addFiles (files) {
    var all = Array.prototype.slice.call(files || [])
    var room = MAX_PHOTOS - S.photos.length
    var list = all.slice(0, room)
    if (all.length > room) toast('Added ' + room + ' of ' + all.length + ': ' + MAX_PHOTOS + ' photos is the most per capture')
    if (!list.length) return
    S.busy = true; render()
    if (S.kind === 'equipment') refreshEarly()
    var chain = Promise.resolve()
    list.forEach(function (f) {
      chain = chain.then(function () {
        return loadImage(f).then(function (r) {
          S.photos.push({ uri: scaled(r.img, AI_EDGE), file: f }); URL.revokeObjectURL(r.url)
        })
      })
    })
    chain.catch(function (e) { toast(e.message) }).then(function () { S.busy = false; render() })
  }

  // ---------- identify ----------
  function identify () {
    if (!S.status || !S.status.configured) { S.ai = { state: 'off' }; return }
    S.ai = { state: 'pending' }
    var payload = {
      images: S.photos.map(function (p) { return p.uri }),
      hint: S.hint,
      roles: S.photos.map(function (p, i) { return ITEM_ROLES[i] }),
      categories: S.categories.map(function (c) { return c.name }),
      locations: S.locations.map(function (l) { return { id: l.id, path: l._path } }),
      items: S.items.map(function (i) { return { id: i.id, name: i.name, location: itemLocText(i) } }),
      tasks: (S.tasks || []).map(function (t) {
        return { slug: t.slug, name: t.name, equipment: t.equipment_name || '', consumables: (t.consumables || []).map(function (c) { return c.item_name }) }
      })
    }
    // Vendor content type: keeps any upstream express.json() (small limit) off these multi-MB bodies.
    api('POST', CAPTURE + '/identify', payload, { contentType: 'application/vnd.stowage-capture+json' }).then(function (r) {
      S.ai = { state: 'done', result: r }
      if (S.step === 'location' || S.step === 'review') {
        if (S.step === 'review' && !S.form) initForm()
        render()
      }
    }).catch(function (e) {
      S.ai = { state: 'error', error: e.message }
      if (S.step === 'review' && !S.form) initForm()
      if (S.step === 'location' || S.step === 'review') render()
    })
  }

  // Two reads at the same time: the quick model looks at all the photos (what it
  // is, where the label is, duplicates), while the careful model reads the
  // nameplate from the photos taken as close-ups. If those didn't show the
  // serial number clearly, the label is cut from the full-size photos where the
  // first look found it, and read again.
  var readRun = 0
  function identifyEquipment () {
    if (!S.status || !S.status.configured) { S.ai = { state: 'off' }; initEqForm(); return }
    var run = ++readRun, photos = S.photos.slice(), hint = S.hint, t0 = Date.now()
    function current () { return run === readRun }
    var VND = { contentType: 'application/vnd.stowage-capture+json' }
    var payload = {
      images: photos.map(function (p) { return p.uri }),
      hint: hint,
      equipment: (S.equipment || []).map(function (e) {
        return { slug: e.slug, name: e.name, brand: e.brand, model: e.model, serial_number: e.serial_number }
      }),
      tags: equipmentTags(),
      items: S.items.map(function (i) { return { id: i.id, name: i.name } }),
      roles: photos.map(function (p, i) { return EQ_ROLES[i] })
    }
    S.ai = { state: 'pending' }
    S.readReq = { first: payload, plate: null } // kept for "Compare reading speed"
    function readPlate (images) {
      if (current()) S.readReq.plate = { images: images, hint: hint }
      return api('POST', CAPTURE + '/read-plate', { images: images, hint: hint }, VND)
    }
    function failed (e) { return { error: e.message } }

    var early = photos.length > 1
      ? Promise.all(photos.slice(1).map(closeUpImage)).then(readPlate).catch(failed)
      : Promise.resolve(null)
    var firstMs
    var first = api('POST', CAPTURE + '/identify-equipment', payload, VND).then(function (r) { firstMs = Date.now() - t0; return r })

    first.then(function (r) {
      return early.then(function (e) {
        r.together = !!e
        if (e && !e.error) mergePlate(r, e, photos.length - 1)
        var views = (r.plate_views || []).filter(function (v) { return photos[v.photo - 1] })
        if (!views.length || (e && !e.error && e.serial_status === 'read' && !labelIsSmall(views))) {
          if (e && e.error) r.closeup = 'failed: ' + e.error
          return r
        }
        r.reread = !!e
        if (current()) {
          S.ai = { state: 'pending', stage: 'closeup', views: views.length }
          if (S.step === 'eqreview' && !S.eqForm) render()
        }
        return Promise.all(views.map(function (v) {
          var photo = photos[v.photo - 1]
          return v.box && photo.file && boxArea(v) < 0.5 ? cropPlate(photo.file, v.box) : photo.uri
        })).then(readPlate).then(function (close) {
          if (r.closeup === 'used') close.elapsed_ms += r.closeup_ms
          return mergePlate(r, close, views.length)
        }, function (x) { if (r.closeup !== 'used') r.closeup = 'failed: ' + x.message; return r })
      })
    }).then(function (r) {
      if (!current()) return
      if (S.readStart) { r.total_ms = Date.now() - S.readStart; r.prep_ms = t0 - S.readStart }
      r.send_ms = Math.max(0, firstMs - (r.elapsed_ms || 0))
      S.ai = { state: 'done', result: r }
      if (S.step === 'eqreview' && !S.eqForm) { initEqForm(); render() }
    }).catch(function (e) {
      if (!current()) return
      S.ai = { state: 'error', error: e.message }
      if (S.step === 'eqreview' && !S.eqForm) { initEqForm(); render() }
    })
  }
  function boxArea (v) { var b = v.box; return b ? (b.right - b.left) * (b.bottom - b.top) : 1 }
  // True when no photo after the first shows the label at a readable size.
  function labelIsSmall (views) {
    return !views.some(function (v) { return v.photo > 1 && boxArea(v) >= 0.1 })
  }
  // A close-up photo at the largest size Claude reads, from the original file.
  function closeUpImage (photo) {
    if (!photo.file) return photo.uri
    return loadImage(photo.file).then(function (r) {
      var uri = scaled(r.img, PLATE_EDGE); URL.revokeObjectURL(r.url); return uri
    }, function () { return photo.uri })
  }

  // The fields the confirm screen edits, in screen order. All map 1:1 to the
  // tracker's equipment record.
  var EQ_FIELDS = [
    { key: 'name', label: 'Name' },
    { key: 'brand', label: 'Brand' },
    { key: 'model', label: 'Model' },
    { key: 'serial_number', label: 'Serial number' },
    { key: 'purchase_date', label: 'Purchase or install date', type: 'date' },
    { key: 'warranty_until', label: 'Warranty until', type: 'date' },
    { key: 'description', label: 'Description', area: true }
  ]

  function initEqForm () {
    var r = (S.ai && S.ai.result) || {}
    var desc = []
    if (r.description) desc.push(r.description)
    if (r.part_number) desc.push('Part number: ' + r.part_number + '.')
    if (r.nameplate_details) desc.push('Nameplate: ' + r.nameplate_details + '.')
    var known = {}; equipmentTags().forEach(function (t) { known[t.toLowerCase()] = t })
    var tags = []
    ;(r.existing_tags || []).forEach(function (t) { tags.push({ name: known[t.toLowerCase()] || t, on: true, isNew: !known[t.toLowerCase()] }) })
    ;(r.new_tags || []).forEach(function (t) { tags.push({ name: t, on: false, isNew: true }) })

    var match = r.match_equipment_slug ? eqBySlug(r.match_equipment_slug) : null
    S.eqForm = {
      mode: match ? 'update' : 'new', // 'new' | 'update'
      matchSlug: match ? match.slug : null,
      matchReason: r.match_reason || '',
      spareId: r.spare_item_id || null,
      values: {
        name: r.name || '',
        brand: r.brand || '',
        model: r.model || '',
        serial_number: r.serial_number || '',
        purchase_date: r.purchase_date || '',
        warranty_until: '',
        description: desc.join(' ')
      },
      ticks: {}, // update mode: field key -> include this change
      tags: tags,
      tagQuery: '',
      findManuals: true
    }
    if (match) setDefaultTicks()
  }

  // Update mode: a blank field on the existing record is filled (ticked); a
  // field that would change starts unticked; the description is appended, not
  // replaced, and also starts unticked.
  function setDefaultTicks () {
    var f = S.eqForm; var cur = eqBySlug(f.matchSlug) || {}
    f.ticks = {}
    EQ_FIELDS.forEach(function (fd) {
      var nv = String(f.values[fd.key] || '').trim(); var ov = String(cur[fd.key] || '').trim()
      if (!nv || nv === ov || fd.key === 'name') return
      f.ticks[fd.key] = !ov
    })
    if (f.ticks.description !== undefined) f.ticks.description = false
  }

  function eqChanges () {
    var f = S.eqForm; var cur = eqBySlug(f.matchSlug) || {}
    var out = []
    EQ_FIELDS.forEach(function (fd) {
      if (f.ticks[fd.key] === undefined) return
      var nv = String(f.values[fd.key] || '').trim(); var ov = String(cur[fd.key] || '').trim()
      var to = fd.key === 'description' && ov ? ov + '\n' + nv : nv
      out.push({ key: fd.key, label: fd.label, from: ov, to: to, added: nv, on: f.ticks[fd.key] })
    })
    return out
  }

  // ---------- form ----------
  function initForm () {
    var r = (S.ai && S.ai.result) || {}
    var consName = (S.status && S.status.consumableCategory) || 'Consumable'
    var tags = []
    function addTag (name, on, suggested) {
      var exists = !!catByName(name)
      for (var i = 0; i < tags.length; i++) if (tags[i].name.toLowerCase() === name.toLowerCase()) { tags[i].on = tags[i].on || on; return }
      tags.push({ name: exists ? catByName(name).name : name, on: on, isNew: !exists, suggested: !!suggested })
    }
    ;(r.existing_categories || []).forEach(function (n) { addTag(n, true, true) })
    ;(r.new_categories || []).forEach(function (n) { addTag(n, false, true) })
    if (r.is_consumable) addTag(consName, true, false)

    var notes = []
    if (r.manufacturer) notes.push('Manufacturer: ' + r.manufacturer)
    if (r.part_number) notes.push('Part number: ' + r.part_number)
    if (r.serial_number) notes.push('Serial number: ' + r.serial_number)
    if (r.description) notes.push(r.description)

    var taskById = {}
    ;(S.tasks || []).forEach(function (t) { taskById[t.slug] = t })
    var links = (r.maintenance_tasks || []).filter(function (t) { return taskById[t.slug] }).map(function (t) {
      return { slug: t.slug, name: taskById[t.slug].name, on: true, qty: t.qty_per_service || 1, reason: t.reason || '' }
    })

    var dup = r.duplicate_item_id ? S.items.filter(function (i) { return i.id === r.duplicate_item_id })[0] : null
    // Backstop: same part number already in an item's name or notes.
    if (!dup && r.part_number && String(r.part_number).replace(/\W/g, '').length >= 5) {
      var pn = String(r.part_number).replace(/\W/g, '').toLowerCase()
      dup = S.items.filter(function (i) {
        return ((i.name || '') + ' ' + (i.notes || '')).replace(/\W/g, '').toLowerCase().indexOf(pn) >= 0
      })[0] || null
    }

    S.form = {
      mode: dup ? 'merge' : 'new',
      dupId: dup ? dup.id : null,
      name: r.name || '',
      qty: r.quantity || 1,
      notes: notes.join('\n'),
      consumable: !!r.is_consumable,
      target: r.suggested_restock_target != null ? r.suggested_restock_target : '',
      expires: r.expires_at || '',
      acquired: '',
      price: '',
      tags: tags,
      tagQuery: '',
      links: links,
      attach: true,
      itemQuery: '',
      invOpen: !!dup, // the existing-item section is unfolded
      suspectId: dup ? dup.id : null, // the app's own guess, not your pick
      ex: null // the existing item's own details, editable (see useExisting)
    }
    if (dup) useExisting(dup)
  }

  function itemById (id) { return S.items.filter(function (i) { return i.id === id })[0] || null }

  // Lines from the photo that an existing record doesn't have yet. Maker, part
  // number and serial number are only added when missing. Claude's description
  // goes in by itself only when the notes are blank: next to notes you wrote it
  // would mostly repeat them, so there it is offered as a button.
  function newFacts (it, r) {
    var norm = function (s) { return String(s || '').replace(/[^a-z0-9]/gi, '').toLowerCase() }
    var words = (it.name || '') + '\n' + (it.notes || '')
    return [['Manufacturer', r.manufacturer], ['Part number', r.part_number], ['Serial number', r.serial_number]].filter(function (x) {
      if (!x[1]) return false
      var v = norm(x[1])
      // A very short value could match by accident inside another number.
      return v.length < 4 ? words.toLowerCase().indexOf((x[0] + ': ' + x[1]).toLowerCase()) < 0 : norm(words).indexOf(v) < 0
    }).map(function (x) { return x[0] + ': ' + x[1] })
  }

  // Point the form at an existing item: its details become editable, with what
  // the photo adds filled in. "was" is the record as read, so that only real
  // changes are sent.
  function useExisting (it) {
    var f = S.form; var r = (S.ai && S.ai.result) || {}
    var consName = ((S.status && S.status.consumableCategory) || 'Consumable').toLowerCase()
    var str = function (v) { return v == null ? '' : String(v) }
    var was = { name: str(it.name), notes: str(it.notes), target: str(it.target_quantity), expires: str(it.expires_at), acquired: str(it.acquired_date), price: str(it.price_paid) }
    var add = newFacts(it, r)
    if (!was.notes.trim() && r.description) add.push(r.description)
    f.mode = 'merge'; f.dupId = it.id; f.itemQuery = ''
    if ((it.categories || []).some(function (c) { return c.name.toLowerCase() === consName })) f.consumable = true
    f.ex = Object.assign({}, was, {
      was: was,
      notes: (was.notes.trim() ? [was.notes.replace(/\s+$/, '')] : []).concat(add).join('\n'),
      expires: was.expires || r.expires_at || '',
      thumb: !it.thumbnail // replace the thumbnail? Yes by itself only when there is none
    })
  }

  // The changed details, as Stowage Management's PATCH /items/:id takes them.
  function exChanges () {
    var f = S.form; var x = f.ex; var w = x.was; var out = {}
    if (x.name.trim() !== w.name.trim()) out.name = x.name.trim()
    if (x.notes.trim() !== w.notes.trim()) out.notes = x.notes.trim() || null
    if (f.consumable && String(x.target) !== w.target) out.target_quantity = intOrNull(x.target)
    if (f.consumable && x.expires !== w.expires) out.expires_at = x.expires || null
    if (x.acquired !== w.acquired) out.acquired_date = x.acquired || null
    if (String(x.price) !== w.price) out.price_paid = numOrNull(x.price)
    return out
  }

  // Quantity typed on the form. Adding to an existing item may add 0.
  function formQty () {
    var n = Number(S.form.qty)
    return String(S.form.qty).trim() !== '' && Number.isInteger(n) && n >= (S.form.mode === 'merge' ? 0 : 1) ? n : null
  }

  // ---------- rendering ----------
  var STEPS = ['capture', 'location', 'review', 'done']
  var EQ_STEPS = ['capture', 'eqreview', 'eqdone']
  function renderSteps () {
    var list = S.kind === 'equipment' ? EQ_STEPS : STEPS
    var cur = S.step === 'saving' ? (S.kind === 'equipment' ? 'eqreview' : 'review') : S.step
    var i = list.indexOf(cur)
    document.getElementById('steps').innerHTML = i < 0 ? '' : list.map(function (s, k) { return '<span class="' + (k <= i ? 'on' : '') + '"></span>' }).join('')
  }

  function render () {
    renderSteps()
    var v = VIEWS[S.step] || VIEWS.loading
    // Only #page scrolls; the header and the buttons (always last in a view) are
    // outside it. They can't cover the page, and iOS can't misplace them as it
    // does position: fixed bars after scrolling or closing the keyboard.
    var h = v(); var at = h.lastIndexOf('<div class="footer">')
    if (at < 0) at = h.length
    $app.innerHTML = '<div class="page" id="page"><div class="inner">' + h.slice(0, at) + '</div></div>' + h.slice(at)
  }
  // Re-render without jumping to top (for in-page toggles).
  function rerender () {
    var p = document.getElementById('page'); var y = p ? p.scrollTop : 0
    render()
    p = document.getElementById('page'); if (p) p.scrollTop = y
  }

  // The window itself never scrolls, but iOS slides it up to show a field above
  // the keyboard and doesn't always slide it back.
  $app.addEventListener('focusout', function () {
    setTimeout(function () {
      var a = document.activeElement
      if (!a || !/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) window.scrollTo(0, 0)
    }, 100)
  })

  function footer (left, right) {
    return '<div class="footer"><div class="inner">' + (left || '') + (right || '') + '</div></div>'
  }

  var VIEWS = {
    loading: function () { return '<p class="muted center pad"><span class="spinner"></span> Loading inventory…</p>' },

    error: function () {
      if (!S.fatal) {
        return '<div class="card"><h2>Stowage Capture needs a companion plugin</h2>' +
          '<p>Install and enable at least one of these from the Signal K App Store:</p><ul>' +
          '<li><b>Stowage Management</b> (signalk-stowage-mgmt), to add spare parts and supplies to your inventory</li>' +
          '<li><b>Advanced Maintenance Tracker</b> (signalk-advanced-maintenance-tracker), to add equipment, find its manuals and draft maintenance tasks</li></ul>' +
          '<p class="muted small">Stowage Management: ' + (S.stowageMissing === 'missing' ? 'not installed or not enabled' : 'not reachable') +
          '. Maintenance tracker: ' + (S.trackerMissing ? 'not installed or not enabled' : 'not reachable') + '.</p>' +
          '<button class="primary" data-act="retry">Try again</button></div>'
      }
      return '<div class="card"><h2>Can’t reach Stowage Management</h2><p>' + esc(S.fatal) +
        '</p><p class="muted small">Check that signalk-stowage-mgmt is installed and enabled on this server.</p>' +
        '<button class="primary" data-act="retry">Try again</button></div>'
    },

    login: function () {
      return '<div class="card"><h2>Sign in to Signal K</h2>' +
        '<label class="f">Username</label><input id="lu" autocomplete="username" autocapitalize="off">' +
        '<label class="f">Password</label><input id="lp" type="password" autocomplete="current-password">' +
        '<p id="lerr" class="bad small"></p>' +
        '<button class="primary big" data-act="login">Sign in</button></div>'
    },

    capture: function () {
      var eq = S.kind === 'equipment'
      var h = ''
      // The switch shows whenever the capture plugin is running. Add equipment
      // also needs the maintenance tracker; when it can't be reached (or only
      // accepts admins), say so on that tab rather than hiding the choice.
      var canEq = !!S.equipment
      var canItem = !S.stowageMissing
      if (!canItem) {
        eq = true
        h += '<p class="muted small">Add item needs <b>Stowage Management</b> (signalk-stowage-mgmt)' +
          (S.stowageMissing === 'missing' ? '. Install it from the App Store to add spare parts and supplies.' : ', which isn’t answering right now.') + '</p>'
      } else if (canEq || (S.status && !S.status.missing)) {
        h += '<div class="chips kind">' +
          '<span class="chip ' + (eq ? 'off' : '') + '" data-act="kind" data-k="item">📦 Add item</span>' +
          '<span class="chip ' + (eq ? '' : 'off') + '" data-act="kind" data-k="equipment">⚙️ Add equipment</span></div>'
      }
      if (S.equipment && S.status && !S.status.missing && (S.status.review || eq)) {
        h += '<p><button class="' + (S.status.review ? 'primary' : '') + ' small-btn" data-act="tomanuals">' + manualsLabel() +
          (S.status.review ? ' (' + S.status.review + ')' : '') + '</button></p>'
      }
      h += eq ? '<h2>Photograph the equipment</h2>' : '<h2>Photograph the item</h2>'
      if (eq && !canEq) {
        h += S.trackerDenied
          ? '<div class="banner warn">Adding equipment needs a Signal K admin login, because the maintenance tracker only accepts admins' +
            (S.who && S.who.username ? '. You’re signed in as <b>' + esc(S.who.username) + '</b>' + (S.who.userLevel ? ' (' + esc(S.who.userLevel) + ')' : '') : '') +
            '.<p><button data-act="switchuser">Sign in as another user</button></p></div>'
          : S.trackerMissing
            ? '<div class="banner warn">Adding equipment needs the <b>Advanced Maintenance Tracker</b> plugin (signalk-advanced-maintenance-tracker). Install and enable it from the App Store, then <button class="link" data-act="retry">try again</button>.</div>'
            : '<div class="banner warn">The maintenance tracker isn’t reachable, so equipment can’t be added right now. Check that it’s enabled in Signal K, then <button class="link" data-act="retry">try again</button>.</div>'
      }
      if (S.status && S.status.missing) h += '<div class="banner warn">The capture plugin isn’t enabled — you can still add items, but without automatic identification.</div>'
      else if (S.status && !S.status.configured) h += '<div class="banner warn">No Anthropic API key set in the plugin settings, so you’ll fill in the details yourself.</div>'

      h += eq ? photoSlots(EQ_GUIDE) : photoSlots(ITEM_GUIDE)
      if (S.busy) h += '<p class="muted"><span class="spinner"></span> Processing photo…</p>'
      h += '<label class="f" for="hint">Anything to add? (optional)</label>' +
        '<input id="hint" data-bind="hint" value="' + esc(S.hint) + '" placeholder="' +
        (eq ? 'e.g. installed 2024, aft head' : 'e.g. box of 3, bought May 2026, expires 2028') + '">'
      h += '<input class="hidden-input" id="cam" type="file" accept="image/*" capture="environment" multiple data-file>' +
        '<input class="hidden-input" id="lib" type="file" accept="image/*" multiple data-file>'
      if (S.status && S.status.version) h += '<p class="small muted center version">Stowage Capture v' + esc(S.status.version) + (S.status.configured ? ' · <button class="link" data-act="totimings">Timings</button>' : '') + '</p>'
      h += eq
        ? footer('<button data-act="eqmanual" ' + (canEq ? '' : 'disabled') + '>Skip photo</button>',
          '<button class="primary" data-act="toeq" ' + (S.photos.length && !S.busy && canEq ? '' : 'disabled') + '>Next: confirm</button>')
        : footer('<button data-act="manual">Skip photo</button>',
          '<button class="primary" data-act="tolocation" ' + (S.photos.length && !S.busy ? '' : 'disabled') + '>Next: location</button>')
      return h
    },

    eqreview: function () {
      if (!S.eqForm) {
        return '<h2>Reading the nameplate…</h2><div class="card center"><p><span class="spinner"></span> ' +
          (S.ai.stage === 'closeup' ? 'Taking a closer look at the nameplate' + (S.ai.views > 1 ? ' (' + S.ai.views + ' views)' : '') + '.' : 'Claude is reading the photos.') + '</p>' +
          '<button class="link" data-act="eqskipai">Fill it in myself instead</button></div>' +
          footer('<button data-act="back" data-to="capture">Back</button>', '')
      }
      var f = S.eqForm, r = S.ai.result || {}
      var h = '<h2>Confirm equipment</h2>'
      if (S.ai.state === 'error') h += '<div class="banner bad">Couldn’t read the nameplate automatically: ' + esc(S.ai.error) + '</div>'
      if (r.confidence) h += '<p><span class="badge ' + r.confidence + '">' + r.confidence + ' confidence</span></p>'
      var checks = r.checks || []
      var infos = checks.filter(function (c) { return c.action !== 'verify' })
      // Verify checks for a field that isn't on screen go in a short list here;
      // the rest appear under their field.
      var shown = {}; EQ_FIELDS.forEach(function (fd) { shown[fd.key] = 1 })
      var loose = checks.filter(function (c) { return c.action === 'verify' && !shown[c.field] })
      if (loose.length) h += '<div class="checklist"><b>To check on the unit</b><ul>' + loose.map(function (c) { return '<li>' + esc(c.note) + '</li>' }).join('') + '</ul></div>'
      if (S.ai.state === 'done' && r.serial_status === 'no_nameplate_visible') {
        h += '<div class="checklist">No nameplate was visible in the photos. <button class="link" data-act="retakeplate">Add a nameplate close-up</button></div>'
      }
      if (/^failed/.test(r.closeup || '') && r.serial_number) {
        h += '<div class="checklist">The careful read of the nameplate didn’t work (' + esc(r.closeup.replace(/^failed: /, '')) + '), so the brand, model and serial number come from the quick look. Check them against the unit.</div>'
      }
      if (infos.length) {
        h += '<details class="notes small"><summary>Notes from Claude (' + infos.length + ')</summary><ul>' +
          infos.map(function (c) { return '<li>' + esc(c.note) + '</li>' }).join('') + '</ul></details>'
      }
      if (r.plate_text) {
        h += '<details class="card plate"><summary>What Claude read on the plate' + (r.closeup === 'used' ? ' (close-up' + (r.closeup_views > 1 ? ' of ' + r.closeup_views + ' views' : '') + ')' : '') + readTimes(r) + '</summary><pre>' + esc(r.plate_text) + '</pre>' + readBreakdown(r) + compareBox() + '</details>'
      }

      // What to do with it
      var match = f.matchSlug && eqBySlug(f.matchSlug)
      var spare = f.spareId && S.items.filter(function (i) { return String(i.id) === String(f.spareId) })[0]
      h += '<div class="card"><b>' + (match ? 'Looks like equipment you already have' : 'What is this?') + '</b>'
      if (match) {
        h += '<div class="small muted">' + esc(match.name) + (match.brand || match.model ? ' — ' + esc([match.brand, match.model].filter(Boolean).join(' ')) : '') +
          (match.serial_number ? ', serial ' + esc(match.serial_number) : '') + '</div>' +
          (f.matchReason ? '<div class="small muted">' + esc(f.matchReason) + '</div>' : '')
      }
      h += eqRadio('new', f.mode === 'new', 'Add as new equipment', match ? 'A second unit, or a replacement recorded separately' : '')
      if (match) h += eqRadio('update', f.mode === 'update', 'Add details to the existing record', 'Only the changes you tick below')
      if (!S.stowageMissing) h += eqRadio('spare', false, 'Put it in inventory as a spare', spare ? 'Inventory already has: ' + spare.name : 'Opens Add item with these details')
      if (!match && S.equipment && S.equipment.length) {
        h += '<select data-act="pickmatch" style="margin-top:8px"><option value="">Or pick existing equipment to add details to…</option>' +
          S.equipment.map(function (e) { return '<option value="' + esc(e.slug) + '">' + esc(e.name + (e.model ? ' — ' + e.model : '')) + '</option>' }).join('') + '</select>'
      }
      h += '</div>'

      if (f.mode === 'update') {
        var changes = eqChanges()
        h += '<h3>Changes to ' + esc(match.name) + '</h3><div class="card">'
        if (!changes.length) h += '<p class="muted small">The record already has everything read from the nameplate.</p>'
        h += changes.map(function (c) {
          return '<label class="task"><input type="checkbox" data-act="eqtick" data-k="' + c.key + '" ' + (c.on ? 'checked' : '') + '>' +
            '<div class="nm"><b>' + esc(c.label) + '</b><div class="why">' +
            (c.key === 'description' && c.from ? 'Add after the existing text: ' + esc(c.added) : (c.from ? esc(c.from) + ' → ' : 'Fill in: ') + esc(c.to)) + '</div>' + fieldHints(c.key, r) + '</div></label>'
        }).join('')
        h += '<p class="small muted">Ticked changes are saved. Blank fields start ticked; anything that would change starts unticked. A new description is added after the existing one.</p></div>'
      } else {
        h += '<div class="card">' + EQ_FIELDS.map(function (fd) {
          var v = f.values[fd.key]
          var attr = 'data-bind="eqForm.values.' + fd.key + '"'
          return '<label class="f">' + esc(fd.label) + '</label>' + (fd.area
            ? '<textarea ' + attr + '>' + esc(v) + '</textarea>'
            : '<input ' + (fd.type ? 'type="' + fd.type + '" ' : 'autocapitalize="off" ') + attr + ' value="' + esc(v) + '">') + fieldHints(fd.key, r)
        }).join('') +
          '<p class="small muted">Put where it is fitted and key part numbers in the description; the tracker has no location field.</p></div>'
      }

      // Tags (sent in full on create; on update, only tags it lacks are added)
      h += '<h3>Tags</h3><div class="card"><div class="chips">' + f.tags.map(function (t, i) {
        return '<span class="chip ' + (t.on ? '' : 'off') + (t.isNew ? ' new' : '') + '" data-act="eqtag" data-i="' + i + '">' +
          (t.on ? '<span class="tick">✓</span>' : '') + esc(t.name) + (t.isNew ? ' <span class="small">(new)</span>' : '') + '</span>'
      }).join('') + (f.tags.length ? '' : '<span class="muted small">No tags yet</span>') + '</div>' +
        '<input id="etq" style="margin-top:10px" data-bind="eqForm.tagQuery" placeholder="Add a tag…" value="' + esc(f.tagQuery) + '" autocomplete="off">' +
        '<div id="eqtagdrop">' + eqTagDropHtml() + '</div></div>'

      var drv = S.status && S.status.drive
      h += '<div class="card"><label class="switch"><span><b>Find manuals</b><div class="small muted">' +
        (drv ? 'Claude searches the web; PDFs are filed in the Drive staging folder for you to check under Review manuals.'
          : 'Google Drive isn’t connected yet, so manuals can’t be filed. To turn this on, go back to the main screen and tap Set up finding manuals.') + '</div></span>' +
        '<input type="checkbox" data-act="findmanuals" ' + (f.findManuals && drv ? 'checked' : '') + (drv ? '' : ' disabled') + '></label></div>'

      h += footer('<button data-act="back" data-to="capture">Back</button>',
        '<button class="primary" data-act="saveeq">' + (f.mode === 'update' ? 'Save changes' : 'Add to tracker') + '</button>')
      return h
    },

    timings: function () {
      var T = S.timings
      var h = '<h2>How long Claude takes</h2>'
      if (!T) h += '<p class="muted"><span class="spinner"></span> Loading…</p>'
      else if (T.error) h += '<div class="banner bad">' + esc(T.error) + '</div>'
      else if (!T.steps.length) h += '<p class="muted">Nothing recorded yet. Times appear here after Claude reads a photo, looks for manuals or drafts tasks.</p>'
      else {
        h += T.steps.map(function (t) {
          return '<div class="card"><div class="row"><b>' + esc(t.step.charAt(0).toUpperCase() + t.step.slice(1)) + '</b><b>' + secs(t.typical_ms) + '</b></div>' +
            '<div class="small muted">' + esc(t.model || '') + ', ' + (t.effort ? esc(t.effort) : 'default') + ' effort</div>' +
            '<div class="small muted">Last: ' + secs(t.last_ms) + ' · ' + t.runs + ' run' + (t.runs === 1 ? '' : 's') + (t.failed ? ', ' + t.failed + ' failed' : '') +
            (t.input_tokens != null ? ' · tokens ' + Number(t.input_tokens).toLocaleString() + ' in, ' + Number(t.output_tokens).toLocaleString() + ' out' : '') + '</div></div>'
        }).join('') +
          '<p class="small muted">The large figure is the typical time: the middle one of the last 20 runs. Times are for Claude’s part only, not uploading photos, downloading manuals or filing them.</p>'
      }
      return h + footer('<button data-act="back" data-to="capture">Back</button>', '')
    },

    manuals: function () {
      var M = S.manuals
      var h = '<h2>' + (manualsSetup() ? 'Set up finding manuals' : 'Review manuals') + '</h2>'
      if (!M) return h + '<p class="muted"><span class="spinner"></span> Loading…</p>' + footer('<button data-act="back" data-to="capture">Back</button>', '')
      if (M.error) h += '<div class="banner bad">' + esc(M.error) + '</div>'
      h += driveCard(M.drive)
      if (!M.cards.length) h += '<p class="muted">Nothing to review. Manuals appear here after you add equipment with “Find manuals” on.</p>'
      h += M.cards.map(manualCard).join('')
      h += '<input class="hidden-input" id="pdfin" type="file" accept="application/pdf" data-pdf>'
      return h + footer('<button data-act="back" data-to="capture">Back</button>', '<button data-act="tomanuals">Refresh</button>')
    },

    eqdone: function () {
      var s = S.saved
      return '<h2>' + esc(s.title) + ' ✓</h2><div class="card"><b>' + esc(s.name) + '</b><div class="small muted">' + esc(s.summary) + '</div></div>' +
        '<div class="card"><ul class="log">' + S.log.map(function (l) { return '<li class="' + (l.ok === false ? 'bad' : 'ok') + '">' + (l.ok === false ? '✗ ' : '✓ ') + esc(l.text) + '</li>' }).join('') + '</ul></div>' +
        '<p class="center"><a href="/signalk-advanced-maintenance-tracker/#/equipment/' + encodeURIComponent(s.slug) + '" class="small">Open ' + esc(s.name) + ' in the Maintenance Tracker</a></p>' +
        '<p class="center"><button data-act="tomanuals">' + manualsLabel() + '</button></p>' +
        footer('', '<button class="primary big" data-act="newitem">📷 Add more</button>')
    },

    location: function () {
      var r = S.ai.result
      var h = '<h2>Where will it be stowed?</h2>' + aiStatusLine()
      var sug = r && r.suggested_location_id
      var chips = []
      if (sug) chips.push({ id: sug, label: '✨ ' + locPath(sug), why: r.location_reason })
      lsGet('stowcap.recent', []).forEach(function (id) {
        if (S._locById[id] && id !== sug && chips.length < 5) chips.push({ id: id, label: '🕘 ' + locPath(id) })
      })
      if (chips.length) {
        h += '<h3>Quick pick</h3><div class="chips">' + chips.map(function (c) {
          return '<span class="chip ' + (S.locId === c.id ? '' : 'off') + '" data-act="pickloc" data-id="' + esc(c.id) + '">' + esc(c.label) + '</span>'
        }).join('') + '</div>'
        if (sug && r.location_reason) h += '<p class="small muted">✨ ' + esc(r.location_reason) + '</p>'
      }
      h += '<h3>All locations</h3><input id="lq" data-bind="locQuery" placeholder="Search locations" value="' + esc(S.locQuery) + '" autocomplete="off">'
      h += '<div class="loclist" id="loclist" style="margin-top:8px">' + locListHtml() + '</div>'
      h += newLocHtml()
      if (!S.locId) h += '<div class="banner warn small" style="margin-top:12px">Pick a location above to continue.</div>'
      h += footer('<button data-act="back" data-to="capture">Back</button>',
        '<button class="primary" data-act="toreview" ' + (S.locId ? '' : 'disabled') + '>' + (S.locId ? 'Next: confirm' : 'Pick a location') + '</button>')
      return h
    },

    review: function () {
      if (!S.form) {
        return '<h2>Identifying…</h2><div class="card center"><p><span class="spinner"></span> Claude is reading the photo.</p>' +
          '<button class="link" data-act="skipai">Fill it in myself instead</button></div>' +
          footer('<button data-act="back" data-to="location">Back</button>', '')
      }
      var f = S.form, r = S.ai.result || {}
      var h = '<h2>Confirm details</h2>'
      if (S.ai.state === 'error') h += '<div class="banner bad">Couldn’t identify automatically: ' + esc(S.ai.error) + '</div>'

      h += '<div class="card hero">' + (S.photos[0] ? '<img src="' + S.photos[0].uri + '" alt="">' : '') +
        '<div><div class="small muted">Stowing at</div><div><b>' + esc(locPath(S.locId)) + '</b></div>' +
        '<button class="link small" data-act="back" data-to="location">Change location</button>' +
        (r.confidence ? '<div><span class="badge ' + r.confidence + '">' + r.confidence + ' confidence</span></div>' : '') +
        '</div></div>' + itemHint(r, 'location')
      // Claude's checks: "verify" hints sit under the field they concern; the
      // rest are folded away. Verify checks for a field not on screen go in a
      // short list here.
      var onScreen = { location: 1, quantity: 1, name: 1, part_number: 1, serial_number: 1, tags: 1, maintenance_tasks: 1 }
      if (f.consumable) onScreen.expires_at = 1
      var checks = r.checks || []
      var loose = checks.filter(function (c) { return c.action === 'verify' && !onScreen[c.field] })
      var infos = checks.filter(function (c) { return c.action !== 'verify' })
      if (loose.length) h += '<div class="checklist"><b>To check on the item</b><ul>' + loose.map(function (c) { return '<li>' + esc(c.note) + '</li>' }).join('') + '</ul></div>'
      if (infos.length) {
        h += '<details class="notes small"><summary>Notes from Claude (' + infos.length + ')</summary><ul>' +
          infos.map(function (c) { return '<li>' + esc(c.note) + '</li>' }).join('') + '</ul></details>'
      }

      // Existing item: Claude's match, or one you pick
      var dup = f.dupId && itemById(f.dupId)
      var ex = f.mode === 'merge' && dup ? f.ex : null
      // Folded to one line to save room on a phone, and opened by itself only
      // when the app suspects a duplicate. Folded, it still says what will
      // happen, and the warning about the location stays in view.
      h += '<div class="card"><details class="inv"' + (f.invOpen ? ' open' : '') + '><summary data-act="invtoggle">' +
        (!dup ? 'Already in the inventory?' : f.suspectId === dup.id ? 'Looks like you already have this' : 'Existing item') +
        (dup && !f.invOpen ? '<span class="small muted">' + (ex ? 'Adding to ' + esc(dup.name) : 'Creating a separate item') + '</span>' : '') + '</summary>'
      if (dup) {
        h += '<div class="small muted">' + esc(dup.name) + ' — ' + dup.actual_quantity + ' at ' + esc(itemLocText(dup) || 'no location') + '</div>' +
          radio('mode', 'merge', f.mode === 'merge', 'Add to the existing item', 'Add 0 or more to its quantity, and fill in its details') +
          radio('mode', 'new', f.mode === 'new', 'Create a separate item', '')
      }
      h += '<label class="f" for="iq">' + (dup ? 'Not the right one? Pick another' : 'Pick it to add to it or fill in its details') + '</label>' +
        '<input id="iq" data-bind="form.itemQuery" placeholder="Search all items" value="' + esc(f.itemQuery) + '" autocomplete="off">' +
        '<div id="itemdrop">' + itemDropHtml() + '</div></details>' +
        (dup ? '<div id="mergewarn">' + mergeWarning(dup) + '</div>' : '') + '</div>'

      h += '<div class="card">'
      if (!ex) h += '<label class="f">Name</label><input data-bind="form.name" value="' + esc(f.name) + '">' + itemHint(r, 'name')
      h += '<label class="f" for="qty">' + (ex ? 'Quantity to add' : 'Quantity') + '</label>' +
        '<div class="stepper"><button data-act="qty" data-d="-1">−</button><input id="qty" type="number" inputmode="numeric" min="' + (ex ? 0 : 1) + '" data-bind="form.qty" value="' + esc(f.qty) + '"><button data-act="qty" data-d="1">+</button>' +
        (ex ? '<button class="zero" data-act="qtyzero">Add 0</button>' : '') + '</div>' +
        (ex ? '<p class="small muted">Add 0 if it’s already counted: only its details change.</p>' : '') + itemHint(r, 'quantity')
      if (ex) {
        h += '<label class="f">Name</label><input id="exname" data-bind="form.ex.name" value="' + esc(ex.name) + '">' +
          (r.name && r.name !== ex.name ? '<button class="link small" data-act="exname">Use “' + esc(r.name) + '”</button>' : '') + itemHint(r, 'name') +
          '<label class="f">Notes</label><textarea id="exnotes" data-bind="form.ex.notes">' + esc(ex.notes) + '</textarea>' +
          (r.description && ex.notes.indexOf(r.description) < 0 ? '<button class="link small" data-act="exdesc">Add Claude’s description</button>' : '') +
          (ex.notes.trim() !== ex.was.notes.trim() && ex.was.notes.trim() ? '<p class="small muted">New details from the photo are at the end. Edit anything here.</p>' : '')
      } else h += '<label class="f">Notes</label><textarea data-bind="form.notes">' + esc(f.notes) + '</textarea>'
      h += itemHint(r, 'part_number') + itemHint(r, 'serial_number') + '</div>'

      // Consumable
      h += '<div class="card"><div class="switch"><div><b>Consumable</b><div class="small muted">Used up in maintenance or daily use — track stock and expiry</div></div>' +
        '<input type="checkbox" data-act="consumable" ' + (f.consumable ? 'checked' : '') + '></div>'
      var d = ex || f; var at = ex ? 'form.ex.' : 'form.' // both hold target, expires, acquired and price
      if (f.consumable) {
        h += '<div class="row"><div><label class="f">Restock target (keep aboard)</label><input type="number" inputmode="numeric" min="0" data-bind="' + at + 'target" value="' + esc(d.target) + '"' +
          (ex && r.suggested_restock_target != null ? ' placeholder="suggested: ' + r.suggested_restock_target + '"' : '') + '></div>' +
          '<div><label class="f">Expires</label><input type="date" data-bind="' + at + 'expires" value="' + esc(d.expires) + '">' + itemHint(r, 'expires_at') + '</div></div>'
      }
      h += '<div class="row"><div><label class="f">Acquired</label><input type="date" data-bind="' + at + 'acquired" value="' + esc(d.acquired) + '"></div>' +
        '<div><label class="f">Price paid</label><input type="number" inputmode="decimal" step="0.01" min="0" data-bind="' + at + 'price" value="' + esc(d.price) + '" placeholder="optional"></div></div>'
      h += '</div>'

      // Tags
      h += '<h3>Tags' + (ex ? ' to add' : '') + '</h3><div class="card">' +
        (ex && dup.categories && dup.categories.length ? '<p class="small muted">Already tagged: ' + esc(dup.categories.map(function (c) { return c.name }).join(', ')) + '</p>' : '') +
        '<div class="chips">' + f.tags.map(function (t, i) {
        return '<span class="chip ' + (t.on ? '' : 'off') + (t.isNew ? ' new' : '') + '" data-act="tag" data-i="' + i + '">' +
          (t.on ? '<span class="tick">✓</span>' : '') + esc(t.name) + (t.isNew ? ' <span class="small">(new)</span>' : '') + '</span>'
      }).join('') + (f.tags.length ? '' : '<span class="muted small">No tags yet</span>') + '</div>' +
        '<input id="tq" style="margin-top:10px" data-bind="form.tagQuery" placeholder="Add a tag…" value="' + esc(f.tagQuery) + '" autocomplete="off">' +
        '<div id="tagdrop">' + tagDropHtml() + '</div>' +
        '<p class="small muted">Dashed tags are new categories — they’re only created if ticked.</p>' + itemHint(r, 'tags') + '</div>'

      // Maintenance tasks
      h += '<h3>Maintenance tasks that use it</h3><div class="card">' + itemHint(r, 'maintenance_tasks')
      if (S.tasks === null) {
        h += '<p class="muted small">' + (S.trackerDenied ? 'Linking tasks needs a Signal K admin login (the maintenance tracker is admin-only).' : 'Maintenance tracker not reachable — skipping task links.') + '</p>'
      } else {
        h += f.links.map(function (l, i) {
          return '<div class="task"><input type="checkbox" data-act="link" data-i="' + i + '" ' + (l.on ? 'checked' : '') + '>' +
            '<div class="nm">' + esc(l.name) + (l.reason ? '<div class="why">' + esc(l.reason) + '</div>' : '') + '</div>' +
            '<input type="number" inputmode="decimal" min="0.1" step="any" data-bind="form.links.' + i + '.qty" value="' + esc(l.qty) + '" aria-label="Quantity per service"></div>'
        }).join('')
        if (!f.links.length) h += '<p class="muted small">None suggested.</p>'
        var linked = {}; f.links.forEach(function (l) { linked[l.slug] = 1 })
        var others = S.tasks.filter(function (t) { return !linked[t.slug] })
        if (others.length) {
          h += '<select data-act="addlink" style="margin-top:8px"><option value="">+ Link another task…</option>' +
            others.map(function (t) { return '<option value="' + esc(t.slug) + '">' + esc(t.name + (t.equipment_name ? ' — ' + t.equipment_name : '')) + '</option>' }).join('') + '</select>'
        }
        h += '<p class="small muted">Number = quantity used per service.</p>'
      }
      h += '</div>'

      if (ex && dup.thumbnail && S.photos.length) {
        h += '<div class="card"><label class="switch"><span>Replace its thumbnail with the new photo</span><input type="checkbox" data-act="exthumb" ' + (ex.thumb ? 'checked' : '') + '></label></div>'
      }
      h += '<div class="card"><label class="switch"><span>Keep full-size photo as an attachment</span><input type="checkbox" data-act="attach" ' + (f.attach ? 'checked' : '') + '></label></div>'

      h += footer('<button data-act="back" data-to="location">Back</button>', '<button class="primary" data-act="save">' + (ex ? 'Update item' : 'Save to inventory') + '</button>')
      return h
    },

    saving: function () {
      return '<h2>Saving…</h2><div class="card"><ul class="log">' + S.log.map(function (l) {
        return '<li class="' + (l.ok === false ? 'bad' : l.ok ? 'ok' : '') + '">' + (l.ok === false ? '✗ ' : l.ok ? '✓ ' : '… ') + esc(l.text) + '</li>'
      }).join('') + '</ul></div>' + (S.saveFailed
        ? footer('<button data-act="back" data-to="' + (S.kind === 'equipment' ? 'eqreview' : 'review') + '">Back to edit</button>', '<button class="primary" data-act="newitem">Start over</button>')
        : '')
    },

    done: function () {
      var s = S.saved
      return '<h2>' + (s.updated ? 'Updated ✓' : 'Added ✓') + '</h2><div class="card hero">' + (s.thumb ? '<img src="' + s.thumb + '" alt="">' : '') +
        '<div><b>' + esc(s.name) + '</b><div class="small muted">' + esc(s.summary) + '</div></div></div>' +
        '<div class="card"><ul class="log">' + S.log.map(function (l) { return '<li class="' + (l.ok === false ? 'bad' : 'ok') + '">' + (l.ok === false ? '✗ ' : '✓ ') + esc(l.text) + '</li>' }).join('') + '</ul></div>' +
        '<p class="center"><a href="/signalk-stowage-mgmt/" class="small">Open Stowage Management</a></p>' +
        footer('', '<button class="primary big" data-act="newitem">📷 Capture next item</button>')
    }
  }

  function aiStatusLine () {
    var a = S.ai
    if (a.state === 'pending') return '<p class="small muted"><span class="spinner"></span> Identifying the item in the background…</p>'
    if (a.state === 'done' && a.result) return '<div class="banner info">Identified: <b>' + esc(a.result.name) + '</b></div>'
    if (a.state === 'error') return '<div class="banner bad small">Identification failed: ' + esc(a.error) + ' — pick a location, then fill in the details on the next screen.</div>'
    return ''
  }

  var EQ_ROLES = ['The whole unit', 'Nameplate close-up', 'More of the nameplate', 'More of the nameplate']
  var ITEM_ROLES = ['The item or its packaging', 'Label or part number close-up', 'Another view', 'Another view']
  var EQ_GUIDE = {
    roles: EQ_ROLES,
    steps: ['<b>The whole unit</b>, so Claude can tell what it is and how it is fitted.',
      '<b>A close-up of the nameplate</b>: fill the frame with the plate, hold steady, and tilt the phone or shade the plate to avoid glare.',
      '<b>If the label wraps around the unit</b>, take one close-up of each side, so that between them every part of the label is readable.'],
    afterOne: 'Add the nameplate close-up next: it is how the serial number gets read.',
    note: 'The photos are used to read the nameplate and are not kept.'
  }
  var ITEM_GUIDE = {
    roles: ITEM_ROLES,
    steps: ['<b>The item or its packaging</b>, so Claude can tell what it is. This photo becomes the thumbnail.',
      '<b>A close-up of the label or part number</b>, if it has one: fill the frame, hold steady, and avoid glare.'],
    afterOne: 'If there is a label or part number, add a close-up of it next.',
    note: 'Photos are kept as attachments unless you switch that off on the confirm screen.'
  }

  function photoSlots (g) {
    var h = '<div class="card steps-help"><ol>' + g.steps.map(function (t) { return '<li>' + t + '</li>' }).join('') + '</ol></div><div class="photos">'
    S.photos.forEach(function (p, i) {
      h += '<div class="ph"><img src="' + p.uri + '" alt=""><button class="x" data-act="rmphoto" data-i="' + i + '" aria-label="Remove">×</button>' +
        '<div class="cap">' + (i + 1) + '. ' + esc(g.roles[i]) + '</div></div>'
    })
    if (S.photos.length < MAX_PHOTOS) {
      var n = S.photos.length
      h += '<label class="add" for="cam"><b>📷</b>' + (n + 1) + '. ' + esc(g.roles[n]) + (n >= 1 && g === ITEM_GUIDE || n >= 2 ? ' (optional)' : '') + '</label>'
    }
    h += '</div>'
    if (S.photos.length === 1) h += '<p class="small muted">' + g.afterOne + '</p>'
    h += '<p class="small muted">' + g.note + ' <label class="link" for="lib">Choose from library</label></p>'
    return h
  }

  // Cut the nameplate out of the full-size original photo. Fractions are of the
  // photo's width and height; a margin keeps edge characters in frame.
  function cropPlate (file, box) {
    return loadImage(file).then(function (r) {
      var W = r.img.naturalWidth, H = r.img.naturalHeight
      var mx = (box.right - box.left) * 0.08, my = (box.bottom - box.top) * 0.08
      var x0 = Math.max(0, (box.left - mx) * W), y0 = Math.max(0, (box.top - my) * H)
      var x1 = Math.min(W, (box.right + mx) * W), y1 = Math.min(H, (box.bottom + my) * H)
      var w = x1 - x0, h = y1 - y0
      var k = Math.min(1, AI_EDGE / Math.max(w, h)) // shrink only if still larger than Claude's limit
      var c = document.createElement('canvas')
      c.width = Math.round(w * k); c.height = Math.round(h * k)
      c.getContext('2d').drawImage(r.img, x0, y0, w, h, 0, 0, c.width, c.height)
      URL.revokeObjectURL(r.url)
      return c.toDataURL('image/jpeg', 0.92)
    })
  }

  var PLATE_KEYS = ['plate_text', 'brand', 'model', 'serial_number', 'part_number', 'nameplate_details']

  // Close-up values win where the close-up read something; the serial status
  // follows whichever read supplied the serial number.
  function mergePlate (r, close, views) {
    PLATE_KEYS.forEach(function (k) { if (close[k]) r[k] = close[k] })
    if (close.serial_number || !r.serial_number) r.serial_status = close.serial_status
    // The close-up is the better read of the plate: its checks replace the
    // first read's checks on any plate field the close-up filled in.
    var replaced = {}
    PLATE_KEYS.forEach(function (k) { if (close[k]) replaced[k] = 1 })
    r.checks = (r.checks || []).filter(function (c) { return !replaced[c.field] }).concat(close.checks || [])
    r.closeup = 'used'
    r.closeup_views = views
    r.closeup_ms = close.elapsed_ms
    return r
  }

  // Small, calm hints under a field: Claude's "verify" checks for it, and for
  // the serial number, a note when it couldn't be read in full.
  function fieldHints (key, r) {
    var out = (r.checks || []).filter(function (c) { return c.action === 'verify' && c.field === key }).map(function (c) { return esc(c.note) })
    if (key === 'serial_number' && S.ai.state === 'done') {
      if (r.serial_status === 'partly_legible') out.push('Only partly legible. <button class="link" data-act="retakeplate">Retake the nameplate close-up</button>')
      if (r.serial_status === 'not_on_plate') out.push('No serial number on the plate.')
    }
    return out.length ? '<div class="hint">' + out.map(function (t) { return '<div>' + checkText(t) + '</div>' }).join('') + '</div>' : ''
  }

  // Copy to the clipboard. The page is served over plain http from the server, where
  // the modern clipboard API is not allowed, so fall back to a hidden textarea.
  function copyText (t) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t)
    var ta = document.createElement('textarea')
    ta.value = t; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.opacity = '0'
    document.body.appendChild(ta); ta.select()
    var ok = false; try { ok = document.execCommand('copy') } catch (_) {}
    document.body.removeChild(ta)
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'))
  }

  function itemHint (r, key) {
    var out = ((r && r.checks) || []).filter(function (c) { return c.action === 'verify' && c.field === key })
    return out.length ? '<div class="hint">' + out.map(function (c) { return '<div>' + checkText(esc(c.note)) + '</div>' }).join('') + '</div>' : ''
  }
  // "Check: …", unless the note already starts with "Check".
  function checkText (t) { return /^check\b/i.test(t) ? t : 'Check: ' + t }

  function readTimes (r) {
    return r.total_ms ? '<span class="small muted"> · read in ' + secs(r.total_ms) + '</span>' : ''
  }
  function secs (ms) { return ms == null ? '–' : ms < 90000 ? Math.round(ms / 1000) + ' s' : Math.round(ms / 6000) / 10 + ' min' }

  // Where the wait went. The two reads overlap, so they don't add up.
  function readBreakdown (r) {
    var t = []
    if (r.prep_ms != null) t.push('getting ready ' + secs(r.prep_ms))
    if (r.send_ms != null) t.push('sending photos ' + secs(r.send_ms))
    if (r.elapsed_ms != null) t.push('first look ' + secs(r.elapsed_ms))
    if (r.closeup_ms != null) t.push('close-up ' + secs(r.closeup_ms))
    return t.length ? '<p class="small muted">Times: ' + t.join(', ') + '.' + (r.together ? ' The first look and close-up run together.' : '') + (r.reread ? ' The label was read a second time, cut from the full-size photos.' : '') + '</p>' : ''
  }

  // Read the same photos again at different effort levels, to see whether a
  // faster setting still gets the plate right. Nothing on the form changes.
  function compareBox () {
    if (!S.readReq || !S.readReq.first) return ''
    var C = S.compare
    if (!C) return '<p class="small"><button class="link" data-act="comparespeed">Compare reading speed</button><br><span class="muted">Reads these photos again at different effort levels (' + (S.readReq.plate ? 'four' : 'two') + ' more Claude calls).</span></p>'
    return '<div class="scroll"><table class="timings"><tr><th>Read</th><th>Effort</th><th>Time</th><th>Serial number</th><th>Model</th></tr>' +
      C.rows.map(function (r) {
        return '<tr><td>' + r.label + '</td><td>' + r.effort + '</td>' + (r.error ? '<td colspan="3" class="bad">' + esc(r.error) + '</td>'
          : r.out ? '<td>' + secs(r.out.elapsed_ms) + '</td><td>' + esc(r.out.serial_number || 'not read') + '</td><td>' + esc(r.out.model || 'not read') + '</td>'
            : '<td colspan="3">' + (r.busy ? '<span class="spinner"></span> reading…' : 'waiting') + '</td>') + '</tr>'
      }).join('') + '</table></div>'
  }

  // ---------- manuals review ----------
  var STATE_TEXT = {
    searching: 'Searching',
    check: 'Check the manuals',
    drafting: 'Drafting tasks',
    tasks: 'Tasks to review',
    nothing: 'No manuals found',
    error: 'Problem',
    done: 'Done'
  }

  function driveCard (d) {
    d = d || {}
    var a = d.auth || {}
    var h = '<div class="card"><b>Google Drive</b>'
    var rc = d.rclone || {}
    if (rc.checked && !rc.found) {
      // rclone is a separate program; without it nothing below can work, so
      // say that first instead of failing at the last step.
      return h + '<div class="banner warn"><b>Finding manuals needs rclone on the Signal K server.</b> ' +
        'rclone is a separate program (<a href="https://rclone.org" target="_blank" rel="noopener">rclone.org</a>) that the App Store can’t install. ' +
        (rc.error === 'not found' ? 'It wasn’t found as <code>' + esc(rc.path || 'rclone') + '</code>.' : 'Running <code>' + esc(rc.path || 'rclone') + '</code> failed: ' + esc(rc.error || '')) +
        '</div><p class="small">Install it on the server, or set its full path under <i>rclone command</i> in the plugin settings (tick <i>Show settings for finding manuals</i>), then check again. ' +
        'The steps for Raspberry Pi OS, Docker, macOS and Windows are in ' +
        '<a href="' + README + '#finding-manuals-what-you-need" target="_blank" rel="noopener">Finding manuals: what you need</a>.</p>' +
        '<p><button data-act="rclonecheck">Check again</button></p>' +
        '<p class="small muted">Everything else in the app works without it.</p></div>'
    }
    if (!d.connected && S.driveFinishing) {
      h += '<p class="small muted"><span class="spinner"></span> Finishing: saving the connection and creating the staging folder…</p>'
    } else if (d.connected) {
      h += '<div class="small muted">Connected' + (d.email ? ' as ' + esc(d.email) : '') + '. Manuals go to ' +
        (d.folderLink ? '<a href="' + esc(d.folderLink) + '" target="_blank" rel="noopener">' + esc(d.folder) + '</a>' : esc(d.folder || 'the staging folder')) + '.</div>' +
        '<details class="small"><summary>Can’t see this folder in your own Google Drive?</summary><p>It belongs to ' + esc(d.email || 'the connected account') +
        '. If you normally use a different Google account, sign in to Google Drive as ' + esc(d.email || 'the connected account') + ' and share <b>' + esc(d.folder || '') +
        '</b> with your own account as Editor. You only do this once. Then you can open the manuals and move them wherever you keep them.</p></details>' +
        '<p class="small"><button class="link" data-act="drivedisconnect">Disconnect Google Drive</button></p>'
    } else if (a.state === 'waiting' && a.url) {
      h += '<ol class="small"><li><a href="' + esc(a.url) + '" target="_blank" rel="noopener"><b>Open Google sign-in</b></a> and sign in with the Google account that should own the manuals.</li>' +
        '<li>Click <b>Allow</b>. The browser then tries to open a 127.0.0.1 page, which won’t load. That’s expected.</li>' +
        '<li>Copy the whole address from the address bar and paste it here:</li></ol>' +
        '<textarea data-bind="drivePaste" placeholder="http://127.0.0.1:53682/?state=…&amp;code=…">' + esc(S.drivePaste || '') + '</textarea>' +
        '<p><button class="primary" data-act="drivepaste">Finish connecting</button> <button class="link" data-act="drivecancel">Cancel</button></p>'
    } else {
      if (a.state === 'failed') h += '<div class="banner bad">' + esc(a.error || 'Sign-in failed') + '</div>'
      if (S.driveBusy) h += '<p class="small muted"><span class="spinner"></span> ' + esc(S.driveBusy) + '</p>'
      else {
        if (!d.clientConfigured) {
          h += '<div class="small muted">Not connected. Connecting needs a Google sign-in client of your own (one-time setup), because rclone’s shared one is rate-limited and being retired.</div>' +
            '<details class="small setup" open><summary>Set up the Google client</summary><ol>' +
            '<li>In <a href="https://console.cloud.google.com/" target="_blank" rel="noopener">Google Cloud console</a>, open a project of yours (or create one).</li>' +
            '<li>APIs &amp; Services → Library: enable the <b>Google Drive API</b>.</li>' +
            '<li>Google Auth Platform → Audience (or OAuth consent screen): user type <b>Internal</b> if you have Google Workspace; otherwise <b>External</b>, then <b>Publish app</b> so the sign-in doesn’t expire after 7 days. Give it a name, such as “Boat manuals”.</li>' +
            '<li>Clients (or Credentials) → Create client → type <b>Desktop app</b>. Copy the client ID and the client secret.</li>' +
            '<li>Signal K admin → Server → Plugin Config → Stowage Capture: tick <b>Show settings for finding manuals</b>, paste them into <b>Google OAuth client ID</b> and <b>secret</b>, and tap Save Configuration.</li>' +
            '<li>Come back here and tap Refresh.</li></ol></details>'
        } else {
          // printf + read -rs works in both zsh (the Mac's default shell) and bash;
          // zsh's read -p means something else.
          var cmd = 'printf \'Client secret: \'; read -rs CS; echo; rclone authorize drive "' + d.clientId + '" "$CS" --drive-scope drive.file; unset CS'
          h += '<div class="small muted">Not connected. Connect it once, from a computer, so nothing on the server needs stopping.</div>' +
            '<ol class="small"><li>Check rclone is installed on the computer (<code>which rclone</code>; on a Mac, <code>brew install rclone</code>; otherwise see rclone.org). Then, in a terminal, run this. It asks for the client secret without showing it or saving it in your shell history:' +
            '<div class="cmdrow"><code class="cmd">' + esc(cmd) + '</code><button class="small-btn" data-act="copycmd" data-cmd="' + esc(cmd) + '">Copy</button></div></li>' +
            '<li>Paste the client secret when asked. The browser opens Google’s sign-in. Sign in with the Google account that should own the manuals and click <b>Allow</b>.</li>' +
            '<li>rclone prints a block of text between <code>---&gt;</code> and <code>&lt;---End paste</code>. Copy it (or everything it printed) and paste it here:</li></ol>' +
            '<textarea data-bind="driveToken" placeholder="{&quot;access_token&quot;:…}">' + esc(S.driveToken || '') + '</textarea>' +
            '<p><button class="primary" data-act="drivetoken">Connect</button></p>'
        }
        h += '<p class="small"><button class="link" data-act="driveconnect"' + (d.clientConfigured ? '' : ' disabled') + '>Sign in on the server instead</button> <span class="muted">(needs port 53682 free on the server)</span></p>'
      }
    }
    return h + '</div>'
  }

  function manualCard (c) {
    var e = c.equipment
    var h = '<div class="card mcard"><div class="row"><b>' + esc(e.name) + '</b><span class="badge ' + (c.state === 'check' ? 'medium' : c.state === 'error' ? 'low' : c.state === 'done' ? 'high' : '') + '">' +
      esc(STATE_TEXT[c.state] || c.state) + '</span></div>' +
      '<div class="small muted">' + esc([e.brand, e.model].filter(Boolean).join(' ')) + (e.serial_number ? ', serial ' + esc(e.serial_number) : '') + '</div>'
    if (c.state === 'searching' || c.state === 'drafting') h += '<p class="small"><span class="spinner"></span> ' + esc(c.stage || 'Working') + '…</p>'
    if (c.error) h += '<div class="banner bad">' + esc(c.error) + '</div>'
    var took = [c.searchMs ? 'finding manuals ' + secs(c.searchMs) : '', c.draftMs ? 'drafting tasks ' + secs(c.draftMs) : ''].filter(Boolean)
    if (took.length && c.state !== 'searching' && c.state !== 'drafting') h += '<p class="small muted">Last time: ' + took.join(', ') + '</p>'
    if (c.notes && c.state !== 'searching') h += '<p class="small muted">' + esc(c.notes) + '</p>'
    h += c.docs.map(function (d) {
      var tag = d.status === 'confirmed' ? '<span class="badge high">Looks right</span>' : d.status === 'rejected' ? '<span class="badge low">Wrong file, trashed</span>' : ''
      return '<div class="doc"><div><b>' + esc(d.title) + '</b> ' + tag + '</div>' +
        '<div class="small muted">' + esc(d.type) + (d.publisher ? ' · ' + esc(d.publisher) : '') + (d.manufacturer ? ' (manufacturer)' : '') +
        (d.bytes ? ' · ' + Math.max(1, Math.round(d.bytes / 1048576)) + ' MB' : '') + '</div>' +
        (d.fits ? '<div class="small muted">' + esc(d.fits) + '</div>' : '') +
        '<div class="small">' + [d.link && d.status !== 'rejected' ? '<a href="' + esc(d.link) + '" target="_blank" rel="noopener">Open in Drive</a>' : '',
          d.url ? '<a href="' + esc(d.url) + '" target="_blank" rel="noopener">Source</a>' : ''].filter(Boolean).join(' · ') + '</div>' +
        (d.status === 'staged' ? '<p class="btns"><button class="primary" data-act="docok" data-card="' + c.id + '" data-doc="' + d.id + '">Manual looks right</button> ' +
          '<button data-act="docbad" data-card="' + c.id + '" data-doc="' + d.id + '">Wrong file</button></p>' : '') + '</div>'
    }).join('')
    h += draftSection(c)
    if (c.rejected && c.rejected.length) {
      h += '<details class="small"><summary>' + c.rejected.length + ' candidate' + (c.rejected.length > 1 ? 's' : '') + ' skipped</summary><ul>' +
        c.rejected.map(function (r) { return '<li>' + esc(r.title || r.url) + ': ' + esc(r.reason) + (r.url ? ' (<a href="' + esc(r.url) + '" target="_blank" rel="noopener">link</a>)' : '') + '</li>' }).join('') + '</ul></details>'
    }
    if (c.state !== 'searching' && c.state !== 'drafting') {
      if (c.missingDoc) h += '<div class="checklist">The manuals refer to <b>' + esc(c.missingDoc) + '</b>, which isn’t on this card.</div>'
      if (c.lastSearchFound === 0 && c.searchHint) h += '<p class="small muted">The last search, for “' + esc(c.searchHint) + '”, found nothing new.</p>'
      if (S.lookFor === c.id) {
        h += '<div class="lookfor"><label class="f">What to look for (optional)</label>' +
          '<textarea data-bind="lookHint" rows="2" placeholder="e.g. the IOM (installation, operation and maintenance) manual">' + esc(S.lookHint || '') + '</textarea>' +
          '<p class="btns"><button class="primary" data-act="lookgo" data-card="' + c.id + '">Search</button> <button data-act="lookcancel">Cancel</button></p></div>'
      } else {
        h += '<p><button data-act="lookfor" data-card="' + c.id + '">Look for more manuals</button></p>'
      }
      h += '<div class="addpdf"><select id="pt-' + c.id + '">' + (S.manuals.types || []).map(function (t) { return '<option>' + esc(t) + '</option>' }).join('') + '</select> ' +
        '<button data-act="addpdf" data-card="' + c.id + '">Add a PDF</button></div>' +
        '<p class="small"><button class="link" data-act="mdismiss" data-card="' + c.id + '">Remove this card</button></p>'
    }
    return h + '</div>'
  }

  // ---------- drafted tasks ----------
  function every (e) { return 'Every ' + e.value + ' ' + (e.value === 1 ? e.unit.replace(/s$/, '') : e.unit) }
  // Until Drive is connected there is nothing to review, only setup to do.
  function manualsSetup () { return !!S.status && !S.status.drive && !S.status.review }
  function manualsLabel () { return manualsSetup() ? '🔧 Set up finding manuals' : '📋 Review manuals' }
  function hasInterval (d) { return !!(d.every || d.hours) }
  function interval (d) {
    if (d.every && d.hours) return every(d.every) + ' or ' + d.hours + ' running hours, whichever comes first'
    return d.every ? every(d.every) : d.hours ? 'Every ' + d.hours + ' running hours' : 'No interval'
  }
  // Drafts saved before 0.4.0-beta.7 told the owner to edit a script.
  function draftDescription (d) {
    return (d.fullDescription || d.description || '').replace(/(every [\d.]+) h\. To track by hours, add a meter to sk-hours\.mjs.*?runtime path in the tracker\./, '$1 running hours.')
  }

  // ----- hour meters -----
  // The boat's engine-hour style readings: every Signal K path ending in
  // runTime (seconds, as the tracker expects), plus the paths tracker tasks
  // already use, with the last reading the tracker saw. path -> hours or null.
  function loadMeters () {
    return api('GET', '/signalk/v1/api/vessels/self').catch(function () { return null }).then(function (self) {
      var m = {}
      ;(S.tasks || []).forEach(function (t) {
        if (t.runtime_path) m[t.runtime_path] = typeof t.current_runtime === 'number' ? t.current_runtime : null
      })
      ;(function walk (node, path) {
        if (!node || typeof node !== 'object') return
        if (/runTime$/i.test(path) && ('value' in node || node.meta)) {
          if (typeof node.value === 'number') m[path] = node.value / 3600
          else if (!(path in m)) m[path] = null
          return
        }
        Object.keys(node).forEach(function (k) {
          if (k !== 'meta' && k !== 'values' && k !== '$source') walk(node[k], path ? path + '.' + k : k)
        })
      })(self, '')
      S.meters = m
    })
  }
  // The card's meter: your choice, else the one this equipment's tasks already
  // use, else the one Claude matched. '' means none.
  function meterPath (c) {
    var m = S.meters || {}
    if (c.meter && typeof c.meter.path === 'string') return c.meter.path
    var t = (S.tasks || []).filter(function (t) { return t.equipment_slug === c.equipment.slug && t.runtime_path })[0]
    if (t) return t.runtime_path
    var d = (c.drafts || []).filter(function (d) { return d.hoursPath && d.hoursPath in m })[0]
    return d ? d.hoursPath : ''
  }
  function hoursNow (path) { var v = path && S.meters ? S.meters[path] : null; return typeof v === 'number' ? Math.round(v * 10) / 10 : null }
  function servicedToday (c) { return !c.lastServiced || c.lastServiced === today() }
  // Hours at the last service: what you typed, else the meter's reading now if
  // the service counts as today. For an older date it can't be known.
  function hoursAtService (c) {
    if (c.meter && typeof c.meter.hours === 'number') return c.meter.hours
    return servicedToday(c) ? hoursNow(meterPath(c)) : null
  }
  function meterHint (c) {
    var p = meterPath(c); var now = hoursNow(p); var at = hoursAtService(c)
    if (!p) return 'Hours intervals are saved, but won’t come due by hours until you set the task’s runtime path in the Maintenance Tracker.'
    if (at === null) {
      return servicedToday(c)
        ? 'This meter has no reading yet. Enter its hours, or the countdown can’t start.'
        : 'Enter the hours at that service, or the countdown can’t start.'
    }
    if (now !== null && at > now) return 'That’s more than the meter reads now (' + now + ' h).'
    return ''
  }
  function meterHintHtml (c) { var t = meterHint(c); return t ? '<div class="hint"><div>' + esc(t) + '</div></div>' : '' }
  function showMeterHint (c) { var e = document.getElementById('mh-' + c.id); if (e) e.innerHTML = meterHintHtml(c) }
  function hoursPlaceholder (c) {
    var now = hoursNow(meterPath(c))
    return now !== null && servicedToday(c) ? now + ' (reading now)' : ''
  }
  function meterSection (c) {
    var p = meterPath(c); var paths = Object.keys(S.meters || {}).sort()
    if (p && paths.indexOf(p) < 0) paths.unshift(p)
    return '<label class="f small">Hour meter</label><select data-act="meterpath" data-card="' + c.id + '">' +
      '<option value="">' + (paths.length ? 'No hour meter yet' : 'No hour meters found in Signal K') + '</option>' +
      paths.map(function (x) {
        var n = hoursNow(x)
        return '<option value="' + esc(x) + '"' + (x === p ? ' selected' : '') + '>' + esc(x) + (n !== null ? ' (' + n + ' h)' : ' (no reading)') + '</option>'
      }).join('') + '</select>' +
      '<label class="f small">Hours at last service</label>' +
      '<input type="number" inputmode="decimal" min="0" step="any" id="ms-' + c.id + '" data-act="meterhours" data-card="' + c.id + '" placeholder="' + esc(hoursPlaceholder(c)) + '" value="' + esc(c.meter && typeof c.meter.hours === 'number' ? c.meter.hours : '') + '">' +
      '<div id="mh-' + c.id + '">' + meterHintHtml(c) + '</div>'
  }
  function hoursOrNull (v) { var n = numOrNull(v); return n !== null && n >= 0 ? n : null }
  function saveMeter (c, change) {
    c.meter = Object.assign({}, c.meter, change)
    return api('POST', CAPTURE + '/manuals/' + encodeURIComponent(c.id) + '/meter', change, VND).catch(function (e) { toast(e.message) })
  }

  function draftSection (c) {
    var ds = c.drafts || []
    var pending = ds.filter(function (d) { return d.status === 'pending' })
    var h = ''
    var confirmed = c.docs.some(function (d) { return d.status === 'confirmed' })
    var undecided = c.docs.some(function (d) { return d.status === 'staged' })
    if (c.state === 'drafting') return h
    if (ds.length || c.draftNote) {
      h += '<div class="drafts"><b>Maintenance tasks</b>'
      if (c.draftNote) h += '<p class="small muted">' + esc(c.draftNote) + '</p>'
      if (pending.length) {
        h += '<label class="f small">Last serviced (blank: first service due one interval from today)</label>' +
          '<input type="date" data-act="lastserviced" data-card="' + c.id + '" value="' + esc(c.lastServiced || '') + '">'
        if (pending.some(function (d) { return d.hours })) h += meterSection(c)
      }
      h += ds.map(function (d) { return draftRow(c, d) }).join('')
      var easy = pending.filter(function (d) { return !d.similar && hasInterval(d) })
      if (easy.length > 1) h += '<p><button class="primary" data-act="approveall" data-card="' + c.id + '">Approve all remaining (' + easy.length + ')</button></p>'
      h += '</div>'
    }
    if (confirmed && !undecided && c.state !== 'tasks') {
      h += '<p class="small"><button class="link" data-act="draftnow" data-card="' + c.id + '">' + (ds.length || c.draftNote || c.draftState === 'error' ? 'Draft again' : 'Draft maintenance tasks') + '</button></p>'
    } else if (undecided && confirmed) {
      h += '<p class="small muted">Drafting starts when every document above is marked right or wrong.</p>'
    }
    return h
  }

  function draftRow (c, d) {
    var key = c.id + '/' + d.id
    var ed = S.draftEdit && S.draftEdit.key === key ? S.draftEdit : null
    var tag = d.status === 'approved' ? '<span class="badge high">Added to tracker</span>' : d.status === 'rejected' ? '<span class="badge low">Rejected</span>' : ''
    var h = '<div class="draft' + (d.status !== 'pending' ? ' decided' : '') + '"><div><b>' + esc(d.name) + '</b> ' + tag + '</div>' +
      '<div class="small">' + esc(interval(d)) + '</div>'
    if (d.status === 'pending') {
      if (!hasInterval(d)) h += '<div class="hint"><div>Check: no interval was found for this task. Edit to set one before approving.</div></div>'
      if (d.similar) h += '<div class="hint"><div>Check: looks like your existing task “' + esc(d.similar.name) + '”. Approving adds a second task; the existing one is not changed.</div></div>'
    }
    if (d.quote || d.page) h += '<div class="small muted">' + (d.docTitle ? esc(d.docTitle) : 'Manual') + (d.page ? ', p. ' + d.page : '') + (d.quote ? ': “' + esc(d.quote) + '”' : '') + '</div>'
    if (d.parts && d.parts.length) h += '<div class="small muted">Parts: ' + d.parts.map(function (p) { return esc(p.item_name) + ' × ' + p.qty_per_service }).join(', ') + '</div>'
    if (d.status === 'pending' && !ed) {
      h += '<details class="small"><summary>Description</summary><pre class="desc">' + esc(draftDescription(d)) + '</pre></details>' +
        '<p class="btns"><button class="primary" data-act="draftok" data-card="' + c.id + '" data-draft="' + d.id + '"' + (hasInterval(d) ? '' : ' disabled') + '>Approve</button> ' +
        '<button data-act="draftedit" data-card="' + c.id + '" data-draft="' + d.id + '">Edit</button> ' +
        '<button data-act="draftno" data-card="' + c.id + '" data-draft="' + d.id + '">Reject</button></p>'
    }
    if (ed) {
      h += '<div class="edit"><label class="f">Name</label><input data-bind="draftEdit.name" value="' + esc(ed.name) + '">' +
        '<label class="f">Every (blank for hours only)</label><div class="row2"><input type="number" min="1" data-bind="draftEdit.value" value="' + esc(ed.value) + '">' +
        '<select data-bind="draftEdit.unit">' + ['days', 'weeks', 'months', 'years'].map(function (u) { return '<option' + (u === ed.unit ? ' selected' : '') + '>' + u + '</option>' }).join('') + '</select></div>' +
        '<label class="f">Every, in running hours (blank for calendar only)</label><input type="number" inputmode="decimal" min="0" step="any" data-bind="draftEdit.hours" value="' + esc(ed.hours) + '">' +
        '<label class="f">Description</label><textarea data-bind="draftEdit.description" rows="6">' + esc(ed.description) + '</textarea>' +
        '<p class="btns"><button class="primary" data-act="drafteditok">Save and approve</button> <button data-act="drafteditcancel">Cancel</button></p></div>'
    }
    return h + '</div>'
  }

  // What drafting needs from the tracker and the inventory, which only the
  // app (with your session) can read.
  function draftCtx (card) {
    var eq = eqBySlug(card.equipment.slug) || {}
    return {
      tasks: (S.tasks || []).map(function (t) {
        return { slug: t.slug, name: t.name, equipment_slug: t.equipment_slug || null, interval: [t.time_interval ? t.time_interval + ' ' + t.time_interval_unit : '', t.runtime_interval ? t.runtime_interval + ' hours' : ''].filter(Boolean).join(' or ') }
      }),
      items: (S.items || []).map(function (i) { return { id: i.id, name: i.name } }),
      hour_paths: Object.keys(S.meters || {}),
      purchase_date: eq.purchase_date || null
    }
  }
  var VND = { contentType: 'application/vnd.stowage-capture+json' }

  // Create the task in the tracker (never with a slug, so the tracker picks a
  // unique one and nothing existing can be overwritten), then record it on the card.
  function approveDraft (card, d, edits) {
    edits = edits || {}
    var ev = edits.every !== undefined ? edits.every : d.every
    var hrs = edits.hours !== undefined ? edits.hours : d.hours
    if (!ev && !hrs) return Promise.reject(new Error('Set an interval first'))
    var eq = eqBySlug(card.equipment.slug)
    var ready = hrs ? loadMeters() : Promise.resolve() // a fresh reading to count from
    var find = eq ? Promise.resolve(eq) : refreshInventory().then(function () { return eqBySlug(card.equipment.slug) })
    return ready.then(function () { return find }).then(function (eq) {
      if (!eq) throw new Error('“' + card.equipment.name + '” is no longer in the tracker, so the task can’t be linked to it')
      var body = {
        name: edits.name || d.name,
        description: edits.description || draftDescription(d) || null,
        equipment_id: eq.id,
        is_recurring: true,
        last_maintenance: card.lastServiced || today()
      }
      if (ev) { body.time_interval = ev.value; body.time_interval_unit = ev.unit }
      if (hrs) {
        body.runtime_interval = hrs
        var path = meterPath(card); var at = hoursAtService(card)
        if (path) body.runtime_path = path
        if (at !== null) body.last_runtime = at
      }
      if (d.parts && d.parts.length) body.consumables = d.parts
      return api('POST', TRACKER + '/tasks', body)
    }).then(function (task) {
      if (S.tasks) S.tasks.push(task)
      return api('POST', CAPTURE + '/manuals/' + encodeURIComponent(card.id) + '/drafts/' + encodeURIComponent(d.id) + '/approved',
        { taskSlug: task.slug, name: edits.name, every: edits.every, hours: edits.hours, description: edits.description }, VND)
    })
  }
  function cardById (id) { return ((S.manuals && S.manuals.cards) || []).filter(function (c) { return c.id === id })[0] }
  function draftById (c, id) { return (c.drafts || []).filter(function (d) { return d.id === id })[0] }

  var manualsTimer = null
  function loadManuals (recheck) {
    return api('GET', CAPTURE + '/manuals' + (recheck === true ? '?recheck=1' : '')).then(function (r) {
      S.manuals = r
      S.status.review = r.cards.filter(function (c) { return c.state !== 'done' }).length
      S.status.drive = !!(r.drive && r.drive.connected)
    }, function (e) { S.manuals = S.manuals || { cards: [], types: [] }; S.manuals.error = e.message })
  }
  // Refresh while a search is running or Drive sign-in is finishing; stop when
  // the Review screen is left.
  function pollManuals () {
    clearTimeout(manualsTimer)
    var M = S.manuals
    var busy = M && (M.cards.some(function (c) { return c.state === 'searching' || c.state === 'drafting' }) || S.driveFinishing)
    if (S.step !== 'manuals' || !busy) return
    manualsTimer = setTimeout(function () {
      if (S.step !== 'manuals') return
      loadManuals().then(function () {
        if (S.driveFinishing && S.manuals.drive && S.manuals.drive.connected) { S.driveFinishing = false; toast('Google Drive connected') }
        if (S.driveFinishing && S.manuals.drive && S.manuals.drive.auth.state === 'failed') S.driveFinishing = false
        if (S.step === 'manuals' && !isTyping()) rerender()
        pollManuals()
      })
    }, 4000)
  }
  function isTyping () { var a = document.activeElement; return a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') }
  function cardAction (el, path, method, body) {
    var id = el.getAttribute('data-card')
    el.disabled = true
    return api(method || 'POST', CAPTURE + '/manuals/' + encodeURIComponent(id) + path, body, body ? VND : undefined).then(function () {
      return loadManuals()
    }).catch(function (e) { toast(e.message) }).then(function () { rerender(); pollManuals() })
  }

  function eqRadio (value, checked, label, sub) {
    return '<label class="radio"><input type="radio" name="eqmode" value="' + value + '" data-act="eqmode" ' + (checked ? 'checked' : '') + '>' +
      '<span>' + esc(label) + (sub ? '<div class="small muted">' + esc(sub) + '</div>' : '') + '</span></label>'
  }

  function eqTagDropHtml () {
    var f = S.eqForm; var q = (f && f.tagQuery || '').trim()
    if (!q) return ''
    var have = {}; f.tags.forEach(function (t) { if (t.on) have[t.name.toLowerCase()] = 1 })
    var ql = q.toLowerCase(); var all = equipmentTags()
    var hits = all.filter(function (t) { return t.toLowerCase().indexOf(ql) >= 0 && !have[t.toLowerCase()] }).slice(0, 8)
    var out = hits.map(function (t) { return '<div data-act="eqaddtag" data-name="' + esc(t) + '">' + esc(t) + '</div>' })
    var exact = all.some(function (t) { return t.toLowerCase() === ql })
    if (!exact && !have[ql]) out.push('<div data-act="eqaddtag" data-name="' + esc(q) + '">+ New tag “' + esc(q) + '”</div>')
    return out.length ? '<div class="dropdown">' + out.join('') + '</div>' : ''
  }

  // "Put it in inventory as a spare": hand the nameplate reading to the
  // existing Add item flow, as if Claude had identified it as an item.
  function toSpare () {
    var r = (S.ai && S.ai.result) || {}
    var v = S.eqForm ? S.eqForm.values : {}
    var name = [v.brand, v.model].filter(Boolean).join(' ') || v.name || r.name || ''
    S.ai = {
      state: S.ai && S.ai.state === 'done' ? 'done' : 'off',
      result: {
        name: name,
        manufacturer: v.brand || null,
        part_number: r.part_number || null,
        serial_number: v.serial_number || null,
        description: v.description || null,
        quantity: 1,
        is_consumable: false,
        existing_categories: [],
        new_categories: [],
        maintenance_tasks: [],
        duplicate_item_id: S.eqForm && S.eqForm.spareId,
        confidence: r.confidence
      }
    }
    S.kind = 'item'; S.eqForm = null; S.form = null
    if (!S.locId) { var rec = lsGet('stowcap.recent', []); if (rec[0] && S._locById[rec[0]]) S.locId = rec[0] }
    S.step = 'location'; render()
  }

  function radio (name, value, checked, label, sub) {
    return '<label class="radio"><input type="radio" name="' + name + '" value="' + value + '" data-act="mode" ' + (checked ? 'checked' : '') + '>' +
      '<span>' + esc(label) + (sub ? '<div class="small muted">' + esc(sub) + '</div>' : '') + '</span></label>'
  }

  function mergeWarning (dup) {
    if (S.form.mode !== 'merge') return ''
    if (formQty() === 0) {
      var here = dup.placements && dup.placements.length
        ? dup.placements.some(function (p) { return p.location_id === S.locId }) : dup.location_id === S.locId
      return here ? '<p class="small muted">Its quantity stays at ' + dup.actual_quantity + '.</p>'
        : '<div class="banner warn small">Its record says ' + esc(itemLocText(dup) || 'no location') + ', not ' + esc(locPath(S.locId)) + '. Its quantity and location stay as they are; if it has moved, move it in Stowage Management.</div>'
    }
    if (dup.placements && dup.placements.length) {
      var p = dup.placements.filter(function (p) { return p.location_id === S.locId })[0]
      return p ? '<p class="small muted">Will be added to its stock at ' + esc(locPath(S.locId)) + '.</p>'
        : '<div class="banner warn small">That item is split across locations and none of them is ' + esc(locPath(S.locId)) + '. Add 0 to change only its details, create a separate item, or add the location in Stowage Management first.</div>'
    }
    if (dup.location_id && dup.location_id !== S.locId) {
      return '<div class="banner warn small">The existing item is stowed at ' + esc(locPath(dup.location_id)) + ', so the quantity will be added there — not at ' + esc(locPath(S.locId)) + '.</div>'
    }
    return ''
  }

  // Items to pick from: what is recorded at the chosen location until you type
  // (you are usually standing in front of it), then matches from everywhere.
  function itemDropHtml () {
    var f = S.form; var q = f.itemQuery.trim().toLowerCase()
    var hits = S.items.filter(function (i) {
      if (i.id === f.dupId) return false
      if (q) return ((i.name || '') + ' ' + (i.notes || '')).toLowerCase().indexOf(q) >= 0
      return i.location_id === S.locId || (i.placements || []).some(function (p) { return p.location_id === S.locId })
    })
    if (!q && f.dupId) return '' // one is picked: list others only on a search
    if (!hits.length) return '<p class="small muted">' + (q ? 'No matching items' : 'Nothing is recorded at this location yet.') + '</p>'
    return (q ? '' : '<p class="small muted">Recorded at this location:</p>') + '<div class="dropdown">' + hits.slice(0, 30).map(function (i) {
      return '<div data-act="pickitem" data-id="' + esc(i.id) + '">' + esc(i.name) + '<div class="small muted">' + i.actual_quantity + ' at ' + esc(itemLocText(i) || 'no location') + '</div></div>'
    }).join('') + '</div>' + (hits.length > 30 ? '<p class="small muted">' + (hits.length - 30) + ' more: type to narrow it down.</p>' : '')
  }

  function showMergeWarning () {
    var el = document.getElementById('mergewarn'); var dup = S.form.dupId && itemById(S.form.dupId)
    if (el && dup) el.innerHTML = mergeWarning(dup)
  }

  // All locations: a tree that starts collapsed (▸ expands, ▾ collapses,
  // as in Stowage Management), or a flat list of matches while searching.
  function locListHtml () {
    var q = S.locQuery.trim().toLowerCase()
    if (q) {
      var list = S.locations.filter(function (l) { return l._path.toLowerCase().indexOf(q) >= 0 })
      if (!list.length) return '<div class="loc muted">No matching locations</div>'
      return list.map(function (l) { return locRow(l, 0, false, true) }).join('')
    }
    if (!S.locations.length) return '<div class="loc muted">No locations yet</div>'
    // Ancestors of the picked location, so a collapsed branch shows where it is.
    var anc = {}; var a = S.locId && S._locById[S.locId]; var guard = 0
    while (a && a.parent_id && guard++ < 20) { anc[a.parent_id] = 1; a = S._locById[a.parent_id] }
    function branch (l, depth) {
      var kids = S._kids[l.id] || []
      var open = !!S.locOpen[l.id]
      var h = locRow(l, depth, kids.length ? (open ? 'open' : 'shut') : false, false, anc[l.id], kids.length)
      if (open) h += kids.map(function (k) { return branch(k, depth + 1) }).join('')
      return h
    }
    if (!multiSite()) return S._roots.map(function (l) { return branch(l, 0) }).join('')
    var vessel = vesselSiteId()
    var hasSel = {}; if (S.locId && S._locById[S.locId]) hasSel[S._locById[S.locId].site_id || vessel] = 1
    return S.sites.map(function (site) {
      var roots = S._roots.filter(function (l) { return (l.site_id || vessel) === site.id })
      var key = 'site:' + site.id
      var open = !!S.locOpen[key]
      var h = '<div class="loc site ' + (hasSel[site.id] ? 'anc' : '') + '" data-act="loctoggle" data-id="' + esc(key) + '">' +
        '<span class="fold" aria-hidden="true">' + (roots.length ? (open ? '▾' : '▸') : '') + '</span>' +
        '<span class="i">' + (site.is_vessel ? '⛵' : '🏠') + '</span><div class="nm">' + esc(site.name) +
        (roots.length ? '' : ' <span class="cnt">empty</span>') + '</div></div>'
      if (open) h += roots.map(function (l) { return branch(l, 1) }).join('')
      return h
    }).join('')
  }

  // fold: 'open' | 'shut' | false (no children). The ▸/▾ button toggles;
  // the rest of the row picks the location.
  function locRow (l, depth, fold, showPath, isAnc, nKids) {
    return '<div class="loc ' + (S.locId === l.id ? 'sel' : '') + (isAnc ? ' anc' : '') + '" data-act="pickloc" data-id="' + esc(l.id) + '" style="padding-left:' + (4 + depth * 20) + 'px">' +
      (fold
        ? '<button class="fold" data-act="loctoggle" data-id="' + esc(l.id) + '" aria-expanded="' + (fold === 'open') + '" aria-label="' + (fold === 'open' ? 'Collapse ' : 'Expand ') + esc(l.name) + '">' + (fold === 'open' ? '▾' : '▸') + '</button>'
        : '<span class="fold"></span>') +
      '<span class="i">' + (l.type === 'container' ? '📦' : '🗄️') + '</span><div class="nm"><div>' + esc(l.name) +
      (fold === 'shut' ? ' <span class="cnt">' + nKids + '</span>' : '') + '</div>' +
      (showPath && l.parent_id ? '<div class="path">' + esc(l._path) + '</div>' : '') + '</div></div>'
  }

  function newLocHtml () {
    if (!S.newLoc) return '<p><button class="link" data-act="newloc">+ New container or space</button></p>'
    var n = S.newLoc
    return '<div class="card" style="margin-top:12px"><b>New location</b>' +
      '<label class="f">Name</label><input data-bind="newLoc.name" value="' + esc(n.name) + '" placeholder="e.g. Red filter bin">' +
      '<label class="f">Inside</label><select data-bind="newLoc.parent">' +
      (multiSite()
        ? S.sites.map(function (x) { return '<option value="site:' + esc(x.id) + '" ' + (n.parent === 'site:' + x.id ? 'selected' : '') + '>— Nothing (new top-level storage space at ' + esc(x.name) + ')</option>' }).join('')
        : '<option value="">— Nothing (new top-level storage space)</option>') +
      S.locations.map(function (l) { return '<option value="' + esc(l.id) + '" ' + (n.parent === l.id ? 'selected' : '') + '>' + esc(l._path) + '</option>' }).join('') +
      '</select><div class="row" style="margin-top:10px"><button data-act="cancelloc">Cancel</button><button class="primary" data-act="createloc">Create</button></div></div>'
  }

  function tagDropHtml () {
    var f = S.form; var q = (f && f.tagQuery || '').trim()
    if (!q) return ''
    var have = {}; f.tags.forEach(function (t) { if (t.on) have[t.name.toLowerCase()] = 1 })
    var ql = q.toLowerCase()
    var hits = S.categories.filter(function (c) { return c.name.toLowerCase().indexOf(ql) >= 0 && !have[c.name.toLowerCase()] }).slice(0, 8)
    var out = hits.map(function (c) { return '<div data-act="addtag" data-name="' + esc(c.name) + '">' + esc(c.name) + '</div>' })
    if (!catByName(q) && !have[ql]) out.push('<div data-act="addtag" data-name="' + esc(q) + '">+ Create tag “' + esc(q) + '”</div>')
    return out.length ? '<div class="dropdown">' + out.join('') + '</div>' : ''
  }

  // ---------- events ----------
  function setPath (path, value) {
    var parts = path.split('.'); var o = S
    for (var i = 0; i < parts.length - 1; i++) o = o[parts[i]]
    o[parts[parts.length - 1]] = value
  }

  $app.addEventListener('input', function (e) {
    // Update the meter's hint while you type or pick. Doing it on change would
    // move the page just as you tap Approve, and the tap would miss.
    var act = e.target.getAttribute('data-act')
    if (act === 'meterhours' || act === 'lastserviced') {
      var c = cardById(e.target.getAttribute('data-card')); if (!c) return
      if (act === 'meterhours') c.meter = Object.assign({}, c.meter, { hours: hoursOrNull(e.target.value) })
      else {
        c.lastServiced = e.target.value || null
        var mi = document.getElementById('ms-' + c.id); if (mi) mi.placeholder = hoursPlaceholder(c)
      }
      showMeterHint(c)
      return
    }
    var b = e.target.getAttribute('data-bind')
    if (!b) return
    setPath(b, e.target.value)
    if (b === 'locQuery') document.getElementById('loclist').innerHTML = locListHtml()
    if (b === 'form.itemQuery') document.getElementById('itemdrop').innerHTML = itemDropHtml()
    if (b === 'form.qty') showMergeWarning()
    if (b === 'form.tagQuery') document.getElementById('tagdrop').innerHTML = tagDropHtml()
    if (b === 'eqForm.tagQuery') document.getElementById('eqtagdrop').innerHTML = eqTagDropHtml()
  })

  $app.addEventListener('change', function (e) {
    var t = e.target
    if (t.hasAttribute('data-file')) { addFiles(t.files); t.value = ''; return }
    if (t.hasAttribute('data-pdf')) {
      var f = t.files && t.files[0]; t.value = ''
      if (!f || !S.pdfFor) return
      if (f.size > 60 * 1024 * 1024) return toast('That PDF is over 60 MB; add it in Drive instead')
      var target = S.pdfFor
      toast('Uploading ' + f.name + '…')
      var rd = new FileReader()
      rd.onload = function () {
        api('POST', CAPTURE + '/manuals/' + encodeURIComponent(target.card) + '/pdf',
          { pdf: rd.result, type: target.type, title: f.name.replace(/\.pdf$/i, '') },
          { contentType: 'application/vnd.stowage-capture+json' })
          .then(function () { toast('Added to Drive'); return loadManuals() }, function (e) { toast(e.message) })
          .then(rerender)
      }
      rd.readAsDataURL(f)
      return
    }
    var act = t.getAttribute('data-act')
    if (act === 'consumable') {
      var f = S.form; f.consumable = t.checked
      var cname = (S.status && S.status.consumableCategory) || 'Consumable'
      var tag = f.tags.filter(function (x) { return x.name.toLowerCase() === cname.toLowerCase() })[0]
      if (tag) tag.on = t.checked
      else if (t.checked) f.tags.push({ name: catByName(cname) ? catByName(cname).name : cname, on: true, isNew: !catByName(cname) })
      rerender()
    } else if (act === 'link') {
      S.form.links[+t.getAttribute('data-i')].on = t.checked
    } else if (act === 'attach') {
      S.form.attach = t.checked
    } else if (act === 'mode') {
      S.form.mode = t.value
      if (t.value === 'new' && formQty() === null) S.form.qty = 1 // a new item needs at least 1
      rerender()
    } else if (act === 'exthumb') {
      S.form.ex.thumb = t.checked
    } else if (act === 'eqmode') {
      if (t.value === 'spare') { toSpare(); return }
      S.eqForm.mode = t.value
      if (t.value === 'update') setDefaultTicks()
      rerender()
    } else if (act === 'lastserviced') {
      api('POST', CAPTURE + '/manuals/' + encodeURIComponent(t.getAttribute('data-card')) + '/lastserviced', { date: t.value }, VND)
        .then(loadManuals, function (e) { toast(e.message) })
    } else if (act === 'meterpath') {
      var pc = cardById(t.getAttribute('data-card'))
      // Hours typed for one meter mean nothing on another.
      saveMeter(pc, { path: t.value, hours: null }); rerender()
    } else if (act === 'meterhours') {
      // No redraw here: this fires as you tap Approve, and would swallow the tap.
      saveMeter(cardById(t.getAttribute('data-card')), { hours: hoursOrNull(t.value) })
    } else if (act === 'findmanuals') {
      S.eqForm.findManuals = t.checked
    } else if (act === 'eqtick') {
      S.eqForm.ticks[t.getAttribute('data-k')] = t.checked
    } else if (act === 'pickmatch' && t.value) {
      S.eqForm.matchSlug = t.value; S.eqForm.matchReason = 'Picked by you'; S.eqForm.mode = 'update'
      setDefaultTicks(); rerender()
    } else if (act === 'addlink' && t.value) {
      var task = S.tasks.filter(function (x) { return x.slug === t.value })[0]
      S.form.links.push({ slug: task.slug, name: task.name, on: true, qty: 1, reason: '' })
      rerender()
    }
  })

  $app.addEventListener('click', function (e) {
    var el = e.target.closest('[data-act]')
    if (!el || el.tagName === 'INPUT' || el.tagName === 'SELECT') return
    var act = el.getAttribute('data-act')
    var fn = ACTIONS[act]
    if (fn) { e.preventDefault(); fn(el) }
  })

  var ACTIONS = {
    retry: function () { S.step = 'loading'; render(); start() },
    // Sign out of Signal K so another account (an admin) can sign in.
    switchuser: function () {
      api('PUT', '/signalk/v1/auth/logout').catch(function () {}).then(function () {
        S.who = null; S.trackerDenied = false; S.step = 'login'; render()
      })
    },
    login: function () {
      var u = document.getElementById('lu').value, p = document.getElementById('lp').value
      api('POST', '/signalk/v1/auth/login', { username: u, password: p, rememberMe: true })
        .then(function () { S.step = 'loading'; render(); start() })
        .catch(function (e) { document.getElementById('lerr').textContent = e.status === 401 ? 'Invalid username or password' : e.message })
    },
    rmphoto: function (el) { S.photos.splice(+el.getAttribute('data-i'), 1); render() },
    manual: function () {
      S.photos = []; S.ai = { state: 'off' }; S.step = 'location'; render()
      refreshInventory().then(function () { if (S.step === 'location') rerender() })
    },
    tolocation: function () {
      S.ai = { state: 'pending' }
      if (!S.locId) { var rec = lsGet('stowcap.recent', []); if (rec[0] && S._locById[rec[0]]) S.locId = rec[0] }
      S.step = 'location'; render()
      // Identify with fresh lists, so Claude's duplicate and location
      // suggestions refer to what exists now.
      refreshInventory().then(function () {
        identify()
        if (S.step === 'location') rerender()
      })
    },
    pickloc: function (el) {
      var box = document.getElementById('loclist'); var top = box ? box.scrollTop : 0
      S.locId = el.getAttribute('data-id'); rerender()
      box = document.getElementById('loclist'); if (box) box.scrollTop = top
    },
    loctoggle: function (el) {
      var id = el.getAttribute('data-id')
      if (S.locOpen[id]) delete S.locOpen[id]; else S.locOpen[id] = true
      var box = document.getElementById('loclist'); if (box) box.innerHTML = locListHtml()
    },
    newloc: function () { S.newLoc = { name: '', parent: S.locId || (multiSite() ? 'site:' + vesselSiteId() : '') }; rerender() },
    cancelloc: function () { S.newLoc = null; rerender() },
    createloc: function () {
      var n = S.newLoc
      if (!n.name.trim()) return toast('Give the location a name')
      var site = /^site:/.test(n.parent) ? n.parent.slice(5) : null
      var body = n.parent && !site ? { name: n.name.trim(), type: 'container', parent_id: n.parent } : { name: n.name.trim(), type: 'storage_space' }
      if (site) body.site_id = site
      api('POST', STOWAGE + '/locations', body).then(function (loc) {
        S.locations.push(loc); indexLocations(); S.locId = loc.id; S.newLoc = null
        var a = loc; var g = 0; while (a && a.parent_id && S._locById[a.parent_id] && g++ < 20) { S.locOpen[a.parent_id] = true; a = S._locById[a.parent_id] }
        if (multiSite()) S.locOpen['site:' + (a.site_id || site || vesselSiteId())] = true
        toast('Created ' + loc.name); rerender()
      }).catch(function (e) { toast('Couldn’t create location: ' + e.message) })
    },
    toreview: function () {
      if (!S.locId) return
      S.step = 'review'
      if (!S.form && S.ai.state !== 'pending') initForm()
      render()
    },
    skipai: function () { S.ai = { state: 'off' }; initForm(); render() },
    back: function (el) { S.step = el.getAttribute('data-to'); render() },
    qty: function (el) {
      var f = S.form; var min = f.mode === 'merge' ? 0 : 1; var n = intOrNull(f.qty)
      f.qty = Math.max(min, (n === null ? min : n) + (+el.getAttribute('data-d')))
      document.getElementById('qty').value = f.qty; showMergeWarning()
    },
    qtyzero: function () { S.form.qty = 0; document.getElementById('qty').value = 0; showMergeWarning() },
    invtoggle: function () { S.form.invOpen = !S.form.invOpen; rerender() },
    pickitem: function (el) { var it = itemById(el.getAttribute('data-id')); if (it) { useExisting(it); rerender() } },
    exname: function () { S.form.ex.name = S.ai.result.name; rerender() },
    exdesc: function () { var x = S.form.ex; x.notes = (x.notes.trim() ? x.notes.replace(/\s+$/, '') + '\n' : '') + S.ai.result.description; rerender() },
    tag: function (el) { var t = S.form.tags[+el.getAttribute('data-i')]; t.on = !t.on; rerender() },
    addtag: function (el) {
      var name = el.getAttribute('data-name'); var f = S.form
      var ex = f.tags.filter(function (t) { return t.name.toLowerCase() === name.toLowerCase() })[0]
      if (ex) ex.on = true
      else f.tags.push({ name: catByName(name) ? catByName(name).name : name, on: true, isNew: !catByName(name) })
      f.tagQuery = ''; rerender()
    },
    save: function () { save() },
    kind: function (el) {
      var k = el.getAttribute('data-k')
      if (k === S.kind || (k === 'item' && S.stowageMissing)) return
      S.kind = k; S.ai = { state: 'idle', result: null, error: null }; S.form = null; S.eqForm = null
      rerender()
    },
    comparespeed: function () {
      var q = S.readReq
      var rows = [['First look', 'low', '/identify-equipment', q.first], ['First look', 'medium', '/identify-equipment', q.first]]
      if (q.plate) rows.push(['Close-up', 'medium', '/read-plate', q.plate], ['Close-up', 'high', '/read-plate', q.plate])
      var C = S.compare = { rows: rows.map(function (r) { return { label: r[0], effort: r[1], url: r[2], body: r[3] } }) }
      function show () { if (S.compare === C && S.step === 'eqreview') { rerender(); var d = document.querySelector('details.plate'); if (d) d.open = true } }
      // One at a time, so they don't slow each other down.
      C.rows.reduce(function (p, r) {
        return p.then(function () {
          if (S.compare !== C || S.step !== 'eqreview') return // left the screen or started again
          r.busy = true; show()
          return api('POST', CAPTURE + r.url, Object.assign({}, r.body, { effort: r.effort }), { contentType: 'application/vnd.stowage-capture+json' })
            .then(function (o) { r.out = o }, function (e) { r.error = e.message }).then(function () { r.busy = false; show() })
        })
      }, Promise.resolve())
    },
    totimings: function () {
      S.step = 'timings'; S.timings = null; render()
      api('GET', CAPTURE + '/timings').then(function (r) { S.timings = r }, function (e) { S.timings = { steps: [], error: e.message } })
        .then(function () { if (S.step === 'timings') render() })
    },
    toeq: function () {
      S.readStart = Date.now(); S.compare = null; S.readReq = null
      S.eqForm = null; S.ai = { state: 'pending' }; S.step = 'eqreview'; render()
      // Records may have been added or deleted in the tracker or in Stowage
      // Management since the app opened: reload both before Claude sees them.
      // If a reload fails, keep the last copy rather than stopping.
      recentInventory().then(identifyEquipment, identifyEquipment)
    },
    eqmanual: function () { S.photos = []; S.ai = { state: 'off' }; initEqForm(); S.step = 'eqreview'; render() },
    tomanuals: function () {
      S.step = 'manuals'; if (!S.manuals) render()
      Promise.all([loadManuals(), loadMeters()]).then(function () { if (S.step === 'manuals') { render(); pollManuals() } })
    },
    driveconnect: function () {
      S.driveBusy = 'Starting Google sign-in…'; S.drivePaste = ''; rerender()
      api('POST', CAPTURE + '/drive/connect').catch(function (e) { toast(e.message) }).then(function () {
        S.driveBusy = null; return loadManuals()
      }).then(rerender)
    },
    copycmd: function (el) {
      copyText(el.getAttribute('data-cmd')).then(function () { toast('Copied') }, function () {
        // Couldn't copy: select the command so a long-press or Cmd-C works.
        var code = el.parentNode.querySelector('code'); var r = document.createRange(); r.selectNodeContents(code)
        var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r); toast('Selected: press Cmd-C to copy')
      })
    },
    drivetoken: function () {
      var text = (S.driveToken || '').trim()
      if (!text) return toast('Paste what rclone printed first')
      S.driveBusy = 'Connecting and creating the staging folder…'; rerender()
      api('POST', CAPTURE + '/drive/token', { text: text }).then(function () {
        S.driveToken = ''; toast('Google Drive connected')
      }, function (e) { toast(e.message) }).then(function () {
        S.driveBusy = null; return loadManuals()
      }).then(rerender)
    },
    drivepaste: function () {
      var url = (S.drivePaste || '').trim()
      if (!url) return toast('Paste the address first')
      api('POST', CAPTURE + '/drive/callback', { url: url }).then(function () {
        S.drivePaste = ''; S.driveFinishing = true; S.driveBusy = 'Finishing: creating the staging folder…'
        if (S.manuals && S.manuals.drive) S.manuals.drive.auth = { state: 'finishing' }
        rerender(); pollManuals()
      }, function (e) { toast(e.message) })
    },
    drivecancel: function () { api('POST', CAPTURE + '/drive/cancel').then(loadManuals).then(rerender) },
    rclonecheck: function () {
      loadManuals(true).then(function () {
        var rc = S.manuals && S.manuals.drive && S.manuals.drive.rclone
        toast(rc && rc.found ? 'rclone found' + (rc.version ? ': v' + rc.version : '') : 'rclone still not found')
        rerender()
      })
    },
    drivedisconnect: function () {
      if (!window.confirm('Disconnect Google Drive? Files already in Drive stay there.')) return
      api('POST', CAPTURE + '/drive/disconnect').then(loadManuals).then(rerender)
    },
    docok: function (el) {
      var c = cardById(el.getAttribute('data-card')); el.disabled = true
      refreshInventory().then(function () { cardAction(el, '/docs/' + encodeURIComponent(el.getAttribute('data-doc')) + '/confirm', 'POST', draftCtx(c)) })
    },
    docbad: function (el) {
      var c = cardById(el.getAttribute('data-card')); el.disabled = true
      refreshInventory().then(function () { cardAction(el, '/docs/' + encodeURIComponent(el.getAttribute('data-doc')) + '/reject', 'POST', draftCtx(c)) })
    },
    draftnow: function (el) {
      var c = cardById(el.getAttribute('data-card')); el.disabled = true
      refreshInventory().then(loadMeters).then(function () { cardAction(el, '/draft', 'POST', draftCtx(c)) })
    },
    draftok: function (el) {
      var c = cardById(el.getAttribute('data-card')); var d = draftById(c, el.getAttribute('data-draft'))
      el.disabled = true
      approveDraft(c, d).then(function () { toast('Added “' + d.name + '” to the tracker') }, function (e) { toast(e.message) })
        .then(loadManuals).then(function () { rerender(); pollManuals() })
    },
    draftno: function (el) { cardAction(el, '/drafts/' + encodeURIComponent(el.getAttribute('data-draft')) + '/reject', 'POST', {}) },
    draftedit: function (el) {
      var c = cardById(el.getAttribute('data-card')); var d = draftById(c, el.getAttribute('data-draft'))
      S.draftEdit = { key: c.id + '/' + d.id, card: c.id, draft: d.id, name: d.name, value: d.every ? d.every.value : '', unit: d.every ? d.every.unit : 'months', hours: d.hours || '', description: draftDescription(d) }
      rerender()
    },
    drafteditcancel: function () { S.draftEdit = null; rerender() },
    drafteditok: function (el) {
      var ed = S.draftEdit; var c = cardById(ed.card); var d = draftById(c, ed.draft)
      var v = parseInt(ed.value, 10)
      if (!ed.name.trim()) return toast('Give the task a name')
      var hr = numOrNull(ed.hours)
      if (String(ed.value).trim() && !(v >= 1)) return toast('Set how often, in ' + ed.unit)
      if (hr !== null && !(hr > 0)) return toast('Running hours must be more than 0')
      if (!(v >= 1) && hr === null) return toast('Set how often: in ' + ed.unit + ', in running hours, or both')
      el.disabled = true
      approveDraft(c, d, { name: ed.name.trim(), every: v >= 1 ? { value: v, unit: ed.unit } : null, hours: hr, description: ed.description.replace(/[[\]]/g, '') }).then(function () {
        S.draftEdit = null; toast('Added “' + ed.name.trim() + '” to the tracker')
      }, function (e) { el.disabled = false; toast(e.message) }).then(loadManuals).then(function () { rerender(); pollManuals() })
    },
    approveall: function (el) {
      var c = cardById(el.getAttribute('data-card'))
      var list = (c.drafts || []).filter(function (d) { return d.status === 'pending' && !d.similar && hasInterval(d) })
      el.disabled = true
      var n = 0
      list.reduce(function (p, d) {
        return p.then(function () { return approveDraft(c, d).then(function () { n++ }) })
      }, Promise.resolve()).then(function () { toast('Added ' + n + ' task' + (n === 1 ? '' : 's') + ' to the tracker') },
        function (e) { toast('Stopped after ' + n + ': ' + e.message) })
        .then(loadManuals).then(function () { rerender(); pollManuals() })
    },
    lookfor: function (el) {
      var c = cardById(el.getAttribute('data-card'))
      S.lookFor = c.id; S.lookHint = c.missingDoc ? 'The ' + c.missingDoc.replace(/^the\s+/i, '') : (c.searchHint || '')
      rerender()
    },
    lookcancel: function () { S.lookFor = null; rerender() },
    lookgo: function (el) {
      var hint = (S.lookHint || '').trim()
      S.lookFor = null
      cardAction(el, '/retry', 'POST', { hint: hint })
    },
    mdismiss: function (el) {
      if (!window.confirm('Remove this card? Files already in Drive stay there.')) return
      cardAction(el, '', 'DELETE')
    },
    addpdf: function (el) {
      S.pdfFor = { card: el.getAttribute('data-card'), type: document.getElementById('pt-' + el.getAttribute('data-card')).value }
      document.getElementById('pdfin').click()
    },
    retakeplate: function () {
      // Keep the whole-unit photo; drop the rest and go back for a new close-up.
      S.photos = S.photos.slice(0, 1); S.ai = { state: 'idle', result: null, error: null }; S.eqForm = null
      S.step = 'capture'; render()
    },
    eqskipai: function () { S.ai = { state: 'off' }; initEqForm(); render() },
    eqtag: function (el) { var t = S.eqForm.tags[+el.getAttribute('data-i')]; t.on = !t.on; rerender() },
    eqaddtag: function (el) {
      var name = el.getAttribute('data-name'); var f = S.eqForm
      var ex = f.tags.filter(function (t) { return t.name.toLowerCase() === name.toLowerCase() })[0]
      if (ex) ex.on = true
      else {
        var known = equipmentTags().filter(function (t) { return t.toLowerCase() === name.toLowerCase() })[0]
        f.tags.push({ name: known || name, on: true, isNew: !known })
      }
      f.tagQuery = ''; rerender()
    },
    saveeq: function () { saveEquipment() },
    newitem: function () {
      var keep = { status: S.status, locations: S.locations, sites: S.sites, categories: S.categories, items: S.items, tasks: S.tasks, locId: S.locId, equipment: S.equipment, kind: S.kind,
        stowageMissing: S.stowageMissing, trackerDenied: S.trackerDenied, trackerMissing: S.trackerMissing, who: S.who }
      // freshState drops the location indexes; the location screen can't draw
      // its tree without them.
      S = freshState(keep); indexLocations(); S.step = 'capture'; render()
    }
  }

  // ---------- save ----------
  function step (text) { var l = { text: text, ok: null }; S.log.push(l); render(); return l }

  function save () {
    var f = S.form
    var qty = formQty()
    if (qty === null) return toast(f.mode === 'merge' ? 'Quantity to add must be 0 or more' : 'Quantity must be at least 1')
    if (f.mode === 'new' && !f.name.trim()) return toast('Give the item a name')
    var dup = f.mode === 'merge' && S.items.filter(function (i) { return i.id === f.dupId })[0]
    if (f.mode === 'merge' && !dup) {
      f.mode = 'new'; f.dupId = null; if (!formQty()) f.qty = 1; rerender()
      return toast('The matching item no longer exists in Stowage Management. Switched to Create a separate item.')
    }
    if (dup && !f.ex.name.trim()) return toast('Give the item a name')
    if (dup && qty && dup.placements && dup.placements.length && !dup.placements.some(function (p) { return p.location_id === S.locId })) {
      return toast('Split item has no stock at this location — add 0, or create a separate item')
    }

    S.log = []; S.saveFailed = false; S.step = 'saving'; render()
    var item = null; var thumb = null; var warnings = 0

    var chain = ensureCategories(f.tags.filter(function (t) { return t.on }).map(function (t) { return t.name }))
      .then(function (catIds) {
        if (f.mode === 'new') {
          var l = step('Creating item')
          var body = {
            name: f.name.trim(),
            actual_quantity: qty,
            notes: f.notes.trim() || null,
            location_id: S.locId,
            category_ids: catIds,
            note: 'Added from photo (Stowage Capture)',
            target_quantity: f.consumable ? intOrNull(f.target) : null,
            expires_at: f.consumable && f.expires ? f.expires : null,
            acquired_date: f.acquired || null,
            price_paid: numOrNull(f.price)
          }
          return api('POST', STOWAGE + '/items', body).then(function (it) { item = it; l.ok = true }, function (e) {
            if (e.status === 400 && /location_id/.test(e.message)) {
              throw stale('That location no longer exists in Stowage Management (it was deleted after the app loaded it). Pick the location again.', 'location')
            }
            throw e
          })
        }
        // Existing item. Read it fresh first: its quantity, placements or
        // notes may have changed since the app loaded it, and writing from a
        // stale copy would silently overwrite those changes. The quantity goes
        // last, so that trying again after a failure can't add it twice.
        var changes = exChanges(); var was = f.ex.was
        return api('GET', STOWAGE + '/items/' + dup.id).catch(function (e) {
          if (e.status === 404) throw stale('“' + dup.name + '” was deleted in Stowage Management after the app loaded it. Choose “Create a separate item” instead.', 'review')
          throw e
        }).then(function (cur) {
          item = cur
          var i = S.items.findIndex(function (x) { return x.id === cur.id }); if (i >= 0) S.items[i] = cur
          if ((changes.name !== undefined && cur.name !== was.name) || (changes.notes !== undefined && (cur.notes || '') !== was.notes)) {
            throw stale('“' + cur.name + '” was edited in Stowage Management after the app loaded it. Its current details are shown; check them and save again.', 'review', cur.id)
          }
          var pls = cur.placements || []
          if (qty && pls.length && !pls.some(function (p) { return p.location_id === S.locId })) {
            throw stale('“' + cur.name + '” is now split across locations with no stock here. Create a separate item, or add this location to it in Stowage Management first.', 'review')
          }
          if (!Object.keys(changes).length) return
          var l = step('Updating its details')
          return api('PATCH', STOWAGE + '/items/' + cur.id, changes).then(function (it) {
            item = it; l.ok = true
            // Saved: a retry after a later failure compares against this.
            Object.assign(f.ex.was, { name: it.name, notes: it.notes || '', acquired: f.ex.acquired, price: String(f.ex.price) },
              f.consumable ? { target: String(f.ex.target), expires: f.ex.expires } : {})
          })
        }).then(function () {
          var have = {}; (item.categories || []).forEach(function (c) { have[c.id] = 1 })
          var add = catIds.filter(function (id) { return !have[id] })
          return add.reduce(function (pr, id) {
            return pr.then(function () { return api('POST', STOWAGE + '/items/' + item.id + '/categories', { category_id: id }).then(function (x) { item = x }) })
          }, Promise.resolve()).then(function () { if (add.length) step('Added ' + add.length + ' tag(s)').ok = true })
        }).then(function () {
          if (!qty) { step('Quantity unchanged (' + item.actual_quantity + ')').ok = true; return }
          var l = step('Adding ' + qty + ' to ' + item.name)
          var p = (item.placements || []).filter(function (p) { return p.location_id === S.locId })[0]
          return (p
            ? api('PATCH', STOWAGE + '/items/' + item.id + '/placements/' + p.id, { quantity: p.quantity + qty, note: 'Added from photo (Stowage Capture)' })
            : api('PATCH', STOWAGE + '/items/' + item.id, { actual_quantity: item.actual_quantity + qty, note: 'Added from photo (Stowage Capture)' })
          ).then(function (it) { item = it; l.ok = true })
        })
      })
      .then(function () {
        if (!S.photos.length || (f.mode === 'merge' && item.thumbnail && !f.ex.thumb)) return
        var l = step('Setting thumbnail')
        return squareThumb(S.photos[0].uri).then(function (t) {
          return api('PATCH', STOWAGE + '/items/' + item.id + '/thumbnail', { thumbnail: t }).then(function () { thumb = t; item.thumbnail = t })
        }).then(function () { l.ok = true }, function (e) { l.ok = false; l.text += ': ' + e.message; warnings++ })
      })
      .then(function () {
        if (!f.attach || !S.photos.length) return
        return S.photos.reduce(function (pr, ph, i) {
          return pr.then(function () {
            var l = step('Attaching photo ' + (i + 1))
            var name = 'capture-' + today() + '-' + (i + 1) + '.jpg'
            return api('POST', STOWAGE + '/items/' + item.id + '/attachments', dataUriToBlob(ph.uri), {
              raw: true, headers: { 'Content-Type': 'image/jpeg', 'X-Filename': encodeURIComponent(name) }
            }).then(function () { l.ok = true }, function (e) { l.ok = false; l.text += ': ' + e.message; warnings++ })
          })
        }, Promise.resolve())
      })
      .then(function () {
        var links = f.links.filter(function (l) { return l.on })
        return links.reduce(function (pr, link) {
          return pr.then(function () {
            var l = step('Linking to “' + link.name + '”')
            var qps = numOrNull(link.qty) || 1
            return api('GET', TRACKER + '/tasks/' + encodeURIComponent(link.slug)).then(function (task) {
              var list = (task.consumables || []).filter(function (c) { return c.item_id !== item.id })
              list.push({ item_id: item.id, item_name: item.name, qty_per_service: qps })
              return api('PUT', TRACKER + '/tasks/' + encodeURIComponent(link.slug), { consumables: list })
            }).then(function () { l.ok = true }, function (e) { l.ok = false; l.text += ': ' + e.message; warnings++ })
          })
        }, Promise.resolve())
      })

    chain.then(function () {
      var rec = lsGet('stowcap.recent', []).filter(function (id) { return id !== S.locId })
      rec.unshift(S.locId); lsSet('stowcap.recent', rec.slice(0, 6))
      // refresh the local item list so the next capture's duplicate check sees this one
      var i = S.items.findIndex(function (x) { return x.id === item.id })
      if (i >= 0) S.items[i] = item; else S.items.push(item)
      S.saved = {
        updated: f.mode === 'merge',
        name: item.name,
        thumb: thumb || item.thumbnail,
        summary: (f.mode === 'merge' && qty ? 'Now ' : '') + item.actual_quantity + ' at ' + (itemLocText(item) || locPath(S.locId)) +
          (warnings ? ' — ' + warnings + ' step(s) need attention' : '')
      }
      S.step = 'done'; render()
    }).catch(function (e) {
      if (e.staleTo) {
        // Nothing was saved. Reload, then send the user back to fix the choice.
        refreshInventory().then(function () {
          if (e.staleTo === 'location') S.locId = null
          if (e.keepItem && itemById(e.keepItem)) useExisting(itemById(e.keepItem))
          else if (e.staleTo === 'review' && S.form) { if (!formQty()) S.form.qty = 1; S.form.mode = 'new'; S.form.dupId = null }
          S.log = []; S.saveFailed = false; S.step = e.staleTo; render()
          toast(e.message)
        })
        return
      }
      var last = S.log[S.log.length - 1]
      if (last && last.ok === null) { last.ok = false; last.text += ': ' + e.message } else step('Failed: ' + e.message).ok = false
      S.saveFailed = true; render()
    })
  }

  // An error meaning "the app's copy was out of date"; staleTo is the screen to
  // return to, keepItem the existing item to show again with its current details.
  function stale (msg, to, keepItem) { var e = new Error(msg); e.staleTo = to; e.keepItem = keepItem; return e }

  // Create a new equipment record, or apply only the ticked changes to the
  // matched one. The tracker makes a unique slug from the name when none is
  // sent, so a new record can never replace an existing one.
  function saveEquipment () {
    var f = S.eqForm
    var tags = f.tags.filter(function (t) { return t.on }).map(function (t) { return t.name })
    var req, title, l

    if (f.mode === 'new') {
      var v = f.values
      if (!String(v.name).trim()) return toast('Give the equipment a name')
      var body = { name: String(v.name).trim(), tags: tags }
      EQ_FIELDS.forEach(function (fd) {
        if (fd.key === 'name') return
        var x = String(v[fd.key] || '').trim()
        body[fd.key] = x || null
      })
      S.log = []; S.saveFailed = false; S.step = 'saving'; render()
      l = step('Creating ' + body.name + ' in the tracker')
      req = api('POST', TRACKER + '/equipment', body)
      title = 'Added'
    } else {
      var cur = eqBySlug(f.matchSlug)
      var upd = {}; var n = 0
      eqChanges().forEach(function (c) { if (c.on) { upd[c.key] = c.to || null; n++ } })
      var have = {}; (cur.tags || []).forEach(function (t) { have[t.toLowerCase()] = 1 })
      var addTags = tags.filter(function (t) { return !have[t.toLowerCase()] })
      // The tracker replaces the whole tag list, so send the existing tags plus the new ones.
      if (addTags.length) upd.tags = (cur.tags || []).concat(addTags)
      if (!n && !addTags.length) return toast('Nothing ticked to change')
      S.log = []; S.saveFailed = false; S.step = 'saving'; render()
      l = step('Updating ' + cur.name + ' (' + [n ? n + ' field(s)' : '', addTags.length ? addTags.length + ' tag(s)' : ''].filter(Boolean).join(', ') + ')')
      req = api('PUT', TRACKER + '/equipment/' + encodeURIComponent(cur.slug), upd)
      title = 'Updated'
    }

    req.then(function (eq) {
      l.ok = true
      var i = (S.equipment || []).findIndex(function (x) { return x.slug === eq.slug })
      if (i >= 0) S.equipment[i] = eq; else (S.equipment = S.equipment || []).push(eq)
      S.saved = {
        title: title,
        name: eq.name,
        slug: eq.slug,
        summary: [eq.brand, eq.model].filter(Boolean).join(' ') + (eq.serial_number ? ', serial ' + eq.serial_number : '')
      }
      if (!f.findManuals || !(S.status && S.status.drive)) { S.step = 'eqdone'; render(); return }
      var m = step('Starting the manual search')
      return api('POST', CAPTURE + '/manuals/search', { equipment: eq }).then(function () {
        m.ok = true; m.text = 'Looking for manuals: results appear under Review manuals in a few minutes'
        S.status.review = (S.status.review || 0) + 1
      }, function (e) { m.ok = false; m.text = 'Manual search didn’t start: ' + e.message }).then(function () { S.step = 'eqdone'; render() })
    }).catch(function (e) {
      if (f.mode === 'update' && e.status === 404) {
        // The record was deleted in the tracker after the app loaded it.
        S.equipment = (S.equipment || []).filter(function (x) { return x.slug !== f.matchSlug })
        f.mode = 'new'; f.matchSlug = null; f.ticks = {}
        S.log = []; S.saveFailed = false; S.step = 'eqreview'; render()
        toast('That equipment record no longer exists in the tracker. Switched to Add as new equipment.')
        return
      }
      l.ok = false; l.text += ': ' + e.message
      S.saveFailed = true; render()
    })
  }

  function ensureCategories (names) {
    var ids = []
    return names.reduce(function (pr, name) {
      return pr.then(function () {
        var c = catByName(name)
        if (c) { ids.push(c.id); return }
        var l = step('Creating tag “' + name + '”')
        return api('POST', STOWAGE + '/categories', { name: name }).then(function (cat) {
          S.categories.push(cat); ids.push(cat.id); l.ok = true
        }, function (e) {
          if (e.status !== 409) throw e
          return api('GET', STOWAGE + '/categories').then(function (cats) {
            S.categories = cats; var c2 = catByName(name); if (!c2) throw e
            ids.push(c2.id); l.ok = true
          })
        })
      })
    }, Promise.resolve()).then(function () { return ids })
  }

  start()
})()
