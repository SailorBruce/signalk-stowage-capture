'use strict'
/**
 * How long each Claude call took, and how many tokens it used.
 *
 * Kept in timings.json in the plugin's data folder (the last 500 calls), so
 * steps, models and effort levels can be compared across versions. Holds no
 * photos, names or answers. Recording never gets in the way of the work: a
 * failure to write the file is only logged.
 */
const fs = require('fs')
const fsp = fs.promises
const path = require('path')

const KEEP = 500
const TYPICAL_OF = 20 // the typical time is the median of the last 20 runs

function createTimings ({ dataDir, version, log }) {
  const file = path.join(dataDir, 'timings.json')
  let calls = []
  try { calls = JSON.parse(fs.readFileSync(file, 'utf8')).calls || [] } catch (_) {}
  let saving = Promise.resolve()

  function save () {
    const run = async () => {
      try {
        await fsp.mkdir(dataDir, { recursive: true })
        await fsp.writeFile(file + '.tmp', JSON.stringify({ version: 1, calls }), { mode: 0o600 })
        await fsp.rename(file + '.tmp', file)
      } catch (e) { log(`could not save timings: ${e.message}`) }
    }
    saving = saving.then(run)
    return saving
  }

  /**
   * Start timing one step. add(usage) for each API reply (a manual search can
   * take several); end(ok) records it and returns the entry.
   */
  function start (step, { model, effort } = {}) {
    const t0 = Date.now()
    let input = 0; let output = 0
    return {
      add (u) {
        if (!u) return
        input += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
        output += u.output_tokens || 0
      },
      end (ok) {
        const entry = { at: new Date(t0).toISOString(), step, model: model || null, effort: effort || null, ms: Date.now() - t0, input_tokens: input, output_tokens: output, ok: !!ok, version }
        calls.push(entry)
        if (calls.length > KEEP) calls = calls.slice(-KEEP)
        save()
        return entry
      }
    }
  }

  /** One row per step, model and effort: runs, typical and last time, tokens. */
  function summary () {
    const groups = new Map()
    for (const c of calls) {
      const key = [c.step, c.model, c.effort].join('|')
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(c)
    }
    return [...groups.values()].map(all => {
      const good = all.filter(c => c.ok)
      const recent = good.slice(-TYPICAL_OF)
      const last = all[all.length - 1]
      return {
        step: last.step,
        model: last.model,
        effort: last.effort,
        runs: good.length,
        failed: all.length - good.length,
        typical_ms: median(recent.map(c => c.ms)),
        last_ms: good.length ? good[good.length - 1].ms : null,
        input_tokens: median(recent.map(c => c.input_tokens)),
        output_tokens: median(recent.map(c => c.output_tokens)),
        last_at: last.at,
        version: last.version
      }
    }).sort((a, b) => a.last_at < b.last_at ? 1 : -1)
  }

  return { start, summary, saved: () => saving }
}

function median (v) {
  if (!v.length) return null
  const s = [...v].sort((a, b) => a - b); const m = s.length >> 1
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}

// For callers that don't record (tests, a plugin that isn't started).
const NO_TIMINGS = { start: () => ({ add () {}, end: () => ({}) }), summary: () => [] }

module.exports = { createTimings, NO_TIMINGS }
