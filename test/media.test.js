'use strict'
// The photo store for maintenance log notes (plugin/media.js).

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { tmpDir, JPEG } = require('./helpers')
const { createMedia, MAX_PHOTO_BYTES } = require('../plugin/media.js')

test('stores a JPEG under its SHA-256 and finds it again', (t) => {
  const media = createMedia({ dataDir: tmpDir(t), log: () => {} })
  const r = media.put(JPEG.toString('base64'))
  assert.match(r.id, /^[0-9a-f]{64}\.jpg$/)
  assert.equal(r.existed, false)
  assert.equal(r.bytes, JPEG.length)
  const f = media.file(r.id)
  assert.ok(f)
  assert.deepEqual(fs.readFileSync(f), JPEG)
  assert.equal(path.dirname(f), media.dir)
})

test('accepts a data URI and stores the same photo only once', (t) => {
  const media = createMedia({ dataDir: tmpDir(t), log: () => {} })
  const a = media.put('data:image/jpeg;base64,' + JPEG.toString('base64'))
  const b = media.put(JPEG.toString('base64'))
  assert.equal(a.id, b.id)
  assert.equal(b.existed, true)
  assert.equal(fs.readdirSync(media.dir).length, 1)
})

test('refuses empty data, other formats and oversized photos', (t) => {
  const media = createMedia({ dataDir: tmpDir(t), log: () => {} })
  assert.throws(() => media.put(''), e => e.status === 400)
  assert.throws(() => media.put(Buffer.from('\x89PNG\r\n').toString('base64')), e => e.status === 415)
  const big = Buffer.alloc(MAX_PHOTO_BYTES + 1); JPEG.copy(big)
  assert.throws(() => media.put(big.toString('base64')), e => e.status === 413)
})

test('only serves names it could have created', (t) => {
  const media = createMedia({ dataDir: tmpDir(t), log: () => {} })
  for (const id of ['../x.jpg', 'x.jpg', '0'.repeat(64) + '.jpg', '0'.repeat(64) + '.png', '', null, undefined]) {
    assert.equal(media.file(id), null, String(id))
  }
})
