'use strict'
// Connecting Google Drive (plugin/drive.js): reading what rclone authorize
// printed, and writing rclone.conf privately. Uses a stand-in rclone script,
// so it runs where a script can be executed directly (Linux, macOS).

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const { tmpDir, stubFetch } = require('./helpers')
const { createDrive } = require('../plugin/drive.js')

const posix = process.platform !== 'win32'
const TOKEN = { access_token: 'ya29.test', token_type: 'Bearer', refresh_token: '1//refresh', expiry: '2030-01-01T00:00:00Z' }

/** A stand-in for rclone: mkdir succeeds, lsjson lists the staging folder. */
function fakeRclone (dir) {
  const p = path.join(dir, 'rclone')
  fs.writeFileSync(p, [
    '#!/usr/bin/env node',
    'const a = process.argv.slice(2).filter((x, i, all) => x !== "--config" && all[i - 1] !== "--config")',
    'if (a[0] === "version") process.stdout.write("rclone v1.68.2\\n- os/version: test\\n")',
    'if (a[0] === "lsjson") process.stdout.write(JSON.stringify([{ Name: "staging", ID: "folder-1", IsDir: true }]))',
    ''
  ].join('\n'), { mode: 0o755 })
  return p
}

function make (t, { clientId = '', clientSecret = '', rclone: rc } = {}) {
  const dir = tmpDir(t)
  const rclone = rc || (posix ? fakeRclone(dir) : 'rclone')
  const drive = createDrive({
    dataDir: dir, log: () => {}, error: () => {},
    rclonePath: () => rclone, folderName: () => 'staging',
    clientId: () => clientId, clientSecret: () => clientSecret
  })
  stubFetch(t, () => ({ body: { user: { emailAddress: 'boat@example.com' } } }))
  return { drive, dir, conf: path.join(dir, 'rclone.conf') }
}

test('a fresh install is not connected', (t) => {
  const { drive } = make(t)
  assert.equal(drive.connected(), false)
  const s = drive.status()
  assert.equal(s.connected, false)
  assert.equal(s.clientConfigured, false)
})

test('the status says when your own Google client is set', (t) => {
  const { drive } = make(t, { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'secret' })
  assert.equal(drive.status().clientConfigured, true)
  assert.equal(drive.status().clientId, 'abc.apps.googleusercontent.com')
})

test('rejects a paste with no token in it', async (t) => {
  const { drive } = make(t)
  await assert.rejects(drive.saveToken('Paste the following into your remote machine'), e => e.status === 400)
  await assert.rejects(drive.saveToken('---> {"access_token": "x" <---End paste'), e => e.status === 400)
})

const pastes = {
  'everything rclone printed': `Paste the following into your remote machine --->\n${JSON.stringify(TOKEN)}\n<---End paste`,
  'just the token JSON': JSON.stringify(TOKEN),
  'the base64 form of newer rclone': Buffer.from(JSON.stringify({ token: JSON.stringify(TOKEN) })).toString('base64')
}

for (const [label, text] of Object.entries(pastes)) {
  test(`saves the token from ${label}`, { skip: !posix && 'needs a directly executable stand-in rclone' }, async (t) => {
    const { drive, conf } = make(t, { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'secret' })
    await drive.saveToken(text)
    assert.equal(drive.connected(), true)
    const ini = fs.readFileSync(conf, 'utf8')
    assert.match(ini, /^\[gdrive\]$/m)
    assert.match(ini, /^scope = drive\.file$/m)
    assert.match(ini, /^client_id = abc\.apps\.googleusercontent\.com$/m)
    assert.equal(JSON.parse(/^token = (.+)$/m.exec(ini)[1]).refresh_token, '1//refresh')
    assert.equal(fs.statSync(conf).mode & 0o777, 0o600, 'rclone.conf is private')
    const s = drive.status()
    assert.equal(s.folder, 'staging')
    assert.equal(s.folderId, 'folder-1')
    assert.equal(s.email, 'boat@example.com')
  })
}

test('without your own client, rclone.conf has no client lines', { skip: !posix && 'needs a directly executable stand-in rclone' }, async (t) => {
  const { drive, conf } = make(t)
  await drive.saveToken(JSON.stringify(TOKEN))
  assert.doesNotMatch(fs.readFileSync(conf, 'utf8'), /client_id/)
})

test('disconnect removes the saved sign-in', { skip: !posix && 'needs a directly executable stand-in rclone' }, async (t) => {
  const { drive, conf } = make(t)
  await drive.saveToken(JSON.stringify(TOKEN))
  await drive.disconnect()
  assert.equal(drive.connected(), false)
  assert.equal(fs.existsSync(conf), false)
})

test('finds rclone and its version', { skip: !posix && 'needs a directly executable stand-in rclone' }, async (t) => {
  const { drive } = make(t)
  assert.equal(drive.status().rclone.checked, false)
  const r = await drive.checkRclone()
  assert.equal(r.found, true)
  assert.equal(r.version, '1.68.2')
  assert.equal(drive.status().rclone.hint, null)
})

test('says what to do when rclone is not installed', async (t) => {
  const { drive } = make(t, { rclone: path.join(tmpDir(t), 'no-such-rclone') })
  const r = await drive.checkRclone()
  assert.equal(r.found, false)
  assert.equal(r.error, 'not found')
  assert.match(drive.status().rclone.hint, /Install rclone on the Signal K server/)
  // Connecting fails with the same advice, not a raw spawn error.
  await assert.rejects(drive.saveToken(JSON.stringify(TOKEN)), e => /rclone not found .*Install rclone/.test(e.message) && e.status === 503)
})

test('a missing rclone is checked again, a found one is remembered', async (t) => {
  const missing = path.join(tmpDir(t), 'no-such-rclone')
  const { drive } = make(t, { rclone: missing })
  const first = await drive.checkRclone()
  assert.equal(await drive.checkRclone(), first, 'cached for 30 s')
  const again = await drive.checkRclone(true)
  assert.notEqual(again, first, 'force checks again')
})
