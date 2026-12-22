'use strict'
// Shortening text and naming PDFs (plugin/text.js).

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { clip, pdfTitle } = require('../plugin/text.js')

test('short text is left alone', () => {
  assert.equal(clip('  Fine.  ', 5), 'Fine.')
  assert.equal(clip(null, 10), '')
})

test('long text ends at its last full sentence', () => {
  assert.equal(clip('One is here. Two is here. Three was cut o', 30), 'One is here. Two is here.')
  assert.equal(clip('Every 5.5 hours check the oil level now', 20), 'Every 5.5 hours…', 'a decimal point is not a sentence end')
})

test('with no sentence to keep, it ends at a word', () => {
  assert.equal(clip('Check the raw water impeller, then refit', 31), 'Check the raw water impeller…')
  for (let n = 5; n < 60; n++) assert.ok(clip('Short. ' + 'word '.repeat(40), n).length <= n, String(n))
  assert.equal(clip('x'.repeat(50), 10), 'x'.repeat(9) + '…')
})

test('a PDF title drops its extension, however it is written', () => {
  assert.equal(pdfTitle('Yanmar 4JH3-Service Manualpdf'), 'Yanmar 4JH3-Service Manual')
  assert.equal(pdfTitle('Pump_owners_manual.PDF'), 'Pump owners manual')
  assert.equal(pdfTitle('Manual.pdf.pdf'), 'Manual')
  assert.equal(pdfTitle('pdf'), 'pdf')
  assert.equal(pdfTitle(''), '')
})
