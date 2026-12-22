/*
 * Google Drive connection through rclone, for filing manuals.
 *
 * The sign-in flow (startAuthorize, forwardCallback, extractGoogleAuthUrl,
 * token capture and rclone.conf writing) is adapted from
 * src/services/gdrive-auth-service.ts in signalk-backup-server version 0.7.1,
 * https://github.com/dirkwa/signalk-backup-server, which is licensed under the
 * Apache License, Version 2.0 (see LICENSE-signalk-backup-server in this
 * package). Copyright (c) the signalk-backup-server authors.
 *
 * Changes from the original (Apache 2.0, section 4(b)):
 *  - Rewritten from TypeScript to plain CommonJS JavaScript with no
 *    dependencies; node:http replaces the project's http client.
 *  - Runs rclone directly on the host (path from a setting) with its own
 *    config file in this plugin's data folder, instead of inside a container.
 *  - Reports a clear error when rclone's sign-in port (53682) is already in use.
 *  - The signed-in account is read from Drive's "about" call, which works with
 *    the drive.file permission, instead of Google's userinfo endpoint.
 *  - Added: creating the staging folder, uploading, downloading, looking up file IDs and
 *    moving files to the trash, all with rclone, serialised one at a time.
 *  - Added: saving a token produced by `rclone authorize` on another computer
 *    (rclone's own method for machines without a browser), so the sign-in
 *    port on this machine is never needed; and a weekly keep-alive so an
 *    unused connection isn't retired by Google.
 *  - Added: an optional Google OAuth client of the owner's own (client ID and
 *    secret from plugin settings), passed to rclone authorize and written to
 *    rclone.conf, because rclone's shared client is rate-limited and being
 *    retired during 2026.
 *  - Removed: the provider abstraction and the deprecated remote-name alias.
 */
'use strict'

const { spawn, execFile } = require('child_process')
const fs = require('fs')
const fsp = require('fs/promises')
const http = require('http')
const path = require('path')

const REMOTE = 'gdrive'
const AUTH_PORT = 53682
const AUTH_TIMEOUT_MS = 5 * 60 * 1000
const KEEPALIVE_AFTER_MS = 7 * 24 * 3600 * 1000

function createDrive ({ dataDir, log, error, rclonePath = () => 'rclone', folderName = () => 'advanced-maintenance-tracker-staging', clientId = () => '', clientSecret = () => '' }) {
  const configPath = path.join(dataDir, 'rclone.conf')
  const statePath = path.join(dataDir, 'google-drive.json')
  let proc = null
  let authState = 'idle' // idle | waiting | completed | failed
  let authUrl = null
  let authError = null
  let authTimer = null
  let queue = Promise.resolve() // rclone operations run one at a time

  function readState () {
    try { return JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch (_) { return {} }
  }
  async function writeState (s) {
    const tmp = statePath + '.tmp'
    await fsp.writeFile(tmp, JSON.stringify(s, null, 2), { mode: 0o600 })
    await fsp.rename(tmp, statePath)
  }

  function connected () {
    try { return fs.readFileSync(configPath, 'utf8').includes(`[${REMOTE}]`) } catch (_) { return false }
  }

  // rclone is a separate program that the App Store can't install, so check
  // that it's there (and which version) before offering the Drive sign-in.
  // A found result is kept; a missing one is checked again after 30 s.
  const INSTALL_HINT = 'Install rclone on the Signal K server (see "Finding manuals: what you need" in the README) or set its full path in the plugin settings.'
  let rcloneInfo = { checked: false, found: false, version: null, path: null, error: null, at: 0 }
  function checkRclone (force) {
    const p = rclonePath()
    const fresh = rcloneInfo.checked && rcloneInfo.path === p && (rcloneInfo.found || Date.now() - rcloneInfo.at < 30000)
    if (!force && fresh) return Promise.resolve(rcloneInfo)
    return new Promise(resolve => {
      execFile(p, ['version'], { timeout: 15000 }, (e, stdout) => {
        if (e) {
          rcloneInfo = { checked: true, found: false, version: null, path: p, error: e.code === 'ENOENT' ? 'not found' : String(e.message || e).split('\n')[0], at: Date.now() }
        } else {
          const m = /rclone\s+v?(\d[^\s]*)/i.exec(stdout || '')
          rcloneInfo = { checked: true, found: true, version: m ? m[1] : null, path: p, error: null, at: Date.now() }
        }
        resolve(rcloneInfo)
      })
    })
  }

  function status () {
    const s = readState()
    return {
      rclone: { ...rcloneInfo, hint: rcloneInfo.checked && !rcloneInfo.found ? INSTALL_HINT : null },
      connected: connected(),
      email: s.email || null,
      folder: s.folderName || null,
      folderId: s.folderId || null,
      folderLink: s.folderId ? `https://drive.google.com/drive/folders/${s.folderId}` : null,
      lastUsed: s.lastUsed || null,
      clientId: clientId() || null,
      clientConfigured: !!(clientId() && clientSecret()),
      auth: { state: authState, url: authUrl, error: authError }
    }
  }

  // ----- sign-in (adapted from signalk-backup-server 0.7.1) -----

  function startAuthorize () {
    cancelAuthorize()
    authState = 'waiting'; authUrl = null; authError = null
    return new Promise((resolve, reject) => {
      let out = ''; let err = ''; let urlResolved = false; let tokenCaptured = false
      const own = clientId() && clientSecret() ? [clientId(), clientSecret()] : []
      const p = spawn(rclonePath(), ['authorize', 'drive', ...own, '--drive-scope', 'drive.file', '--auth-no-open-browser'],
        { stdio: ['pipe', 'pipe', 'pipe'] })
      proc = p
      authTimer = setTimeout(() => {
        if (tokenCaptured) return
        authState = 'failed'; authError = 'Sign-in timed out after 5 minutes. Start again.'
        p.kill(); proc = null
        if (!urlResolved) reject(new Error(authError))
      }, AUTH_TIMEOUT_MS)

      p.stderr.on('data', d => {
        const text = d.toString(); err += text
        // rclone prints: "... go to the following link: http://127.0.0.1:53682/auth?state=..."
        const m = text.match(/go to the following link:\s*(http\S+)/)
        if (m && !urlResolved) {
          urlResolved = true
          // Fetch rclone's URL here to get Google's sign-in URL from its redirect,
          // so a phone or computer can open it even though 127.0.0.1 is the server.
          extractGoogleAuthUrl(m[1]).then(
            u => { authUrl = u; resolve({ authUrl: u }) },
            e => { log(`could not extract the Google URL (${e.message}); using rclone's`); authUrl = m[1]; resolve({ authUrl: m[1] }) })
        }
        if (/address already in use|bind:/i.test(text) && !urlResolved) {
          urlResolved = true
          authState = 'failed'
          authError = `rclone could not use port ${AUTH_PORT} on the Signal K server: something else is using it (often signalk-backup's container). See the troubleshooting notes.`
          p.kill()
          reject(new Error(authError))
        }
      })

      p.stdout.on('data', d => {
        out += d.toString()
        const m = out.match(/Paste the following into your remote machine --->\s*(\{[\s\S]*?\})\s*<---End paste/)
        if (m && !tokenCaptured) {
          tokenCaptured = true
          handleToken(m[1].trim()).catch(e => { error(`Drive token not saved: ${e.message}`); authState = 'failed'; authError = e.message })
        }
      })

      p.on('close', code => {
        if (proc !== p) return
        clearTimeout(authTimer); authTimer = null; proc = null
        if (!tokenCaptured && authState === 'waiting') {
          authState = 'failed'; authError = authError || `rclone authorize exited with code ${code}`
          error(`rclone authorize exited without a token: ${err.slice(-400)}`)
        }
        if (!urlResolved) reject(new Error(err.trim() || `rclone authorize exited with code ${code}`))
      })
      p.on('error', e => {
        if (proc !== p) return
        clearTimeout(authTimer); authTimer = null; proc = null
        authState = 'failed'
        authError = e.code === 'ENOENT' ? `rclone not found (${rclonePath()}). ${INSTALL_HINT}` : e.message
        if (!urlResolved) reject(new Error(authError))
      })
    })
  }

  function cancelAuthorize () {
    if (proc) { proc.kill(); proc = null }
    if (authTimer) { clearTimeout(authTimer); authTimer = null }
    authState = 'idle'; authUrl = null; authError = null
  }

  // The browser's redirect to http://127.0.0.1:53682/?state=...&code=... fails
  // on the phone or Mac; the user pastes that address and we pass it to rclone,
  // which is listening on the server.
  async function forwardCallback (callbackUrl) {
    if (authState !== 'waiting') throw new Error('No sign-in in progress. Start again.')
    let u
    try { u = new URL(String(callbackUrl).trim()) } catch (_) { throw new Error('That is not a web address. Copy the whole address from the browser\'s address bar.') }
    if (!u.searchParams.get('code')) throw new Error('That address has no sign-in code in it. Copy it from the page that failed to load after you clicked Allow.')
    const r = await httpGet(`http://127.0.0.1:${AUTH_PORT}${u.pathname}${u.search}`)
    if (r.status >= 400) throw new Error(`rclone rejected the sign-in (HTTP ${r.status}). Start again.`)
  }

  function extractGoogleAuthUrl (rcloneUrl) {
    return httpGet(rcloneUrl).then(r => {
      if (!r.location) throw new Error('rclone did not redirect to Google')
      return r.location
    })
  }

  // Paste-in from `rclone authorize drive --drive-scope drive.file` run on
  // another computer. Accepts the whole terminal output, the text between the
  // markers, or the base64 form newer rclone versions may print.
  async function saveToken (text) {
    const raw = String(text || '')
    const between = raw.match(/--->\s*([\s\S]*?)\s*<---/)
    const body = (between ? between[1] : raw).trim()
    let json = null
    const m = body.match(/\{[\s\S]*\}/)
    if (m) json = m[0]
    else {
      try {
        const dec = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
        const o = JSON.parse(dec)
        json = typeof o.token === 'string' ? o.token : JSON.stringify(o.token || o)
      } catch (_) {}
    }
    if (!json) throw Object.assign(new Error('No rclone token found. Paste everything rclone printed between ---> and <---End paste.'), { status: 400 })
    let t
    try { t = JSON.parse(json) } catch (_) { throw Object.assign(new Error('The pasted token is incomplete. Copy all of it, including the { and }.'), { status: 400 }) }
    if (t.token && typeof t.token === 'string') { json = t.token; t = JSON.parse(json) }
    cancelAuthorize()
    await handleToken(JSON.stringify(t))
  }

  // Google retires a sign-in that goes unused for about six months. Touch the
  // folder if nothing has used the connection for a week.
  async function keepAlive () {
    if (!connected()) return
    const s = readState()
    if (s.lastUsed && Date.now() - Date.parse(s.lastUsed) < KEEPALIVE_AFTER_MS) return
    try {
      await rclone(['lsjson', `${REMOTE}:${s.folderName || folderName()}`, '--max-depth', '1'])
      log('Google Drive keep-alive: ok')
    } catch (e) { error(`Google Drive keep-alive failed: ${e.message}`) }
  }

  async function handleToken (tokenJson) {
    const t = JSON.parse(tokenJson)
    if (!t.access_token || !t.refresh_token) throw new Error('Invalid token: missing access_token or refresh_token')
    // With the owner's own Google client, rclone needs its ID and secret to
    // refresh the token; without them it uses its built-in (shared) client.
    const own = clientId() && clientSecret() ? [`client_id = ${clientId()}`, `client_secret = ${clientSecret()}`] : []
    const ini = [`[${REMOTE}]`, 'type = drive', ...own, 'scope = drive.file', `token = ${tokenJson}`, ''].join('\n')
    await fsp.writeFile(configPath, ini, { mode: 0o600 })
    await fsp.chmod(configPath, 0o600)
    await setupFolder()
    authState = 'completed'; authError = null
    log('Google Drive connected')
  }

  async function disconnect () {
    cancelAuthorize()
    await fsp.rm(configPath, { force: true })
    await fsp.rm(statePath, { force: true })
  }

  // ----- folder and files -----

  // drive.file can only see what this app created, so the staging folder is
  // created here, at the top of the signed-in account's My Drive.
  async function setupFolder () {
    const name = folderName()
    await rclone(['mkdir', `${REMOTE}:${name}`])
    const list = JSON.parse(await rclone(['lsjson', `${REMOTE}:`, '--dirs-only']))
    const dir = list.find(e => e.Name === name)
    let email = null
    try { email = await accountEmail() } catch (e) { log(`could not read the Drive account name: ${e.message}`) }
    await writeState({ folderName: name, folderId: dir ? dir.ID : null, email, lastUsed: new Date().toISOString() })
  }

  // Drive's "about" call names the signed-in user and works with drive.file.
  async function accountEmail () {
    const conf = await fsp.readFile(configPath, 'utf8')
    const m = conf.match(/^token\s*=\s*(.+)$/m)
    const token = m && JSON.parse(m[1]).access_token
    if (!token) return null
    const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)', { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return ((await res.json()).user || {}).emailAddress || null
  }

  // Upload a local file to <staging folder>/<relPath>; returns its Drive ID and link.
  async function upload (localPath, relPath) {
    if (!connected()) throw new Error('Google Drive is not connected')
    const s = readState()
    const remote = `${REMOTE}:${s.folderName || folderName()}/${relPath}`
    await rclone(['copyto', localPath, remote])
    const info = JSON.parse(await rclone(['lsjson', '--stat', remote]))
    return { id: info.ID || null, link: info.ID ? `https://drive.google.com/file/d/${info.ID}/view` : null, remotePath: relPath }
  }

  async function exists (relPath) {
    const s = readState()
    try {
      await rclone(['lsjson', '--stat', `${REMOTE}:${s.folderName || folderName()}/${relPath}`])
      return true
    } catch (_) { return false }
  }

  // Download a file the server filed earlier. By Drive ID first, which still works
  // after the owner moves it out of the staging folder; by path as a fallback.
  async function download (doc, localPath) {
    if (!connected()) throw new Error('Google Drive is not connected')
    if (doc.driveId) {
      try {
        await rclone(['backend', 'copyid', `${REMOTE}:`, doc.driveId, localPath])
        return
      } catch (e) { log(`copyid failed (${e.message}); trying the staging path`) }
    }
    const s = readState()
    await rclone(['copyto', `${REMOTE}:${s.folderName || folderName()}/${doc.remotePath}`, localPath])
  }

  // Move a file within the staging folder. On Drive this is a server-side move
  // (a change of parent folder), so the file keeps its ID and link.
  async function move (fromRel, toRel) {
    const s = readState()
    const root = `${REMOTE}:${s.folderName || folderName()}/`
    await rclone(['moveto', root + fromRel, root + toRel])
  }

  // rclone's Drive backend moves deleted files to the trash by default.
  async function trash (relPath) {
    const s = readState()
    await rclone(['deletefile', `${REMOTE}:${s.folderName || folderName()}/${relPath}`])
  }

  function rclone (args) {
    const run = () => new Promise((resolve, reject) => {
      execFile(rclonePath(), ['--config', configPath, ...args], { timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => {
        if (e && e.code === 'ENOENT') {
          rcloneInfo = { checked: true, found: false, version: null, path: rclonePath(), error: 'not found', at: Date.now() }
          return reject(Object.assign(new Error(`rclone not found (${rclonePath()}). ${INSTALL_HINT}`), { status: 503 }))
        }
        if (e) return reject(new Error(`rclone ${args[0]} failed: ${(stderr || e.message).trim().split('\n').slice(-2).join(' ')}`))
        markUsed().finally(() => resolve(stdout))
      })
    })
    const p = queue.then(run, run)
    queue = p.catch(() => {})
    return p
  }

  async function markUsed () {
    const s = readState()
    if (!s.folderName) return
    s.lastUsed = new Date().toISOString()
    try { await writeState(s) } catch (_) {}
  }

  return { status, checkRclone, startAuthorize, saveToken, keepAlive, download, cancelAuthorize, forwardCallback, disconnect, upload, exists, trash, move, connected, setupFolder }
}

// GET without following redirects; returns status and Location header.
function httpGet (url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      res.resume()
      resolve({ status: res.statusCode, location: res.headers.location })
    })
    req.setTimeout(15000, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
  })
}

module.exports = { createDrive }
