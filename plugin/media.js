'use strict'
/**
 * Photo store for maintenance records.
 *
 * signalk-advanced-maintenance-tracker keeps log notes as markdown but has no
 * place to put a photo. This module stores JPEGs on the server and serves them
 * at a stable URL, so a log note can show one inline with
 *   ![caption](/plugins/signalk-stowage-capture/media/<sha256>.jpg)
 *
 * Files are content-addressed (the name is the SHA-256 of the bytes), so the
 * same photo uploaded twice is stored once and a URL never changes meaning.
 * Only JPEG is accepted: the uploader converts and resizes first (HEIC and
 * full-size phone photos are not useful in a browser log view).
 *
 * Storage: <plugin data dir>/media/, inside ~/.signalk, so Signal K backups
 * include it.
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const MAX_PHOTO_BYTES = 8 * 1024 * 1024
const NAME = /^[0-9a-f]{64}\.jpg$/

function createMedia ({ dataDir, log }) {
  const dir = path.join(dataDir, 'media')

  function ensureDir () {
    fs.mkdirSync(dir, { recursive: true })
  }

  /** Store base64 JPEG bytes. Returns { id, url, bytes, existed }. */
  function put (base64) {
    const b64 = String(base64 || '').replace(/^data:[^;]*;base64,/, '').trim()
    if (!b64) throw Object.assign(new Error('No image data'), { status: 400 })
    const buf = Buffer.from(b64, 'base64')
    if (buf.length > MAX_PHOTO_BYTES) throw Object.assign(new Error('Photo larger than 8 MB; resize it first'), { status: 413 })
    // JPEG files start FF D8 FF.
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      throw Object.assign(new Error('Not a JPEG'), { status: 415 })
    }
    const id = crypto.createHash('sha256').update(buf).digest('hex') + '.jpg'
    ensureDir()
    const file = path.join(dir, id)
    const existed = fs.existsSync(file)
    if (!existed) {
      const tmp = file + '.tmp-' + process.pid
      fs.writeFileSync(tmp, buf)
      fs.renameSync(tmp, file)
      log(`media: stored ${id} (${buf.length} bytes)`)
    }
    return { id, url: `/plugins/signalk-stowage-capture/media/${id}`, bytes: buf.length, existed }
  }

  /** Absolute path for a valid, existing id; otherwise null. */
  function file (id) {
    if (!NAME.test(id)) return null
    const f = path.join(dir, id)
    return fs.existsSync(f) ? f : null
  }

  return { put, file, dir }
}

module.exports = { createMedia, MAX_PHOTO_BYTES }
