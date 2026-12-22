'use strict'
// Small text helpers shared by the plugin's modules.

/**
 * Shorten text to at most max characters without stopping mid-word: at the
 * last full sentence if that keeps at least half, otherwise at a word with "…".
 */
function clip (text, max) {
  const s = String(text == null ? '' : text).trim()
  if (s.length <= max) return s
  let end = 0
  for (const m of s.slice(0, max + 1).matchAll(/[.!?]["')\]”’]*(?=\s)/g)) end = m.index + m[0].length
  if (end >= max / 2) return s.slice(0, end)
  const cut = s.slice(0, max) // the word may end exactly at max - 1
  const space = cut.search(/\s\S*$/)
  return (space > 0 ? cut.slice(0, space) : cut.slice(0, max - 1)).replace(/[\s,;:]+$/, '') + '…'
}

/** A readable title from a PDF's file name: "Pump_manual.pdf", "Pump manualpdf". */
function pdfTitle (name) {
  const s = String(name || '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  const t = s.replace(/([\s.-]*pdf)+$/i, '').trim()
  return t || s
}

module.exports = { clip, pdfTitle }
