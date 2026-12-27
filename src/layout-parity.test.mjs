import test from 'node:test'
import assert from 'node:assert/strict'
import { compareLayout } from './layout-parity.mjs'

const frame = {
  pages: ['summary'],
  sheet: 'detail',
  labels: ['One', 'Two', 'Three', 'Four'].map((text, i) => ({
    text,
    visible: true,
    lines: 1,
    x: 30,
    y: i * 40 + 20,
  })),
}
test('compensates for common system chrome offsets without hiding independent shifts', () => {
  const native = structuredClone(frame)
  for (const l of native.labels) l.y += 23
  const report = compareLayout(frame, native)
  assert.equal(report.offsetY, 23)
  assert.deepEqual(report.review, [])
  native.labels[1].x += 24
  native.labels[2].y += 35
  native.labels[3].lines = 2
  assert.deepEqual(compareLayout(frame, native).review, [
    'Position Two (24, 0pt)',
    'Position Three (0, 35pt)',
    'Wrapping Four (1 vs 2)',
  ])
})
test('wrong destinations fail even if they reuse the same labels', () => {
  for (const bad of [{ pages: [] }, { sheet: undefined }]) {
    assert.ok(compareLayout(frame, { ...frame, ...bad }).errors.length)
  }
})
test('checks visibility on each surface, tolerating duplicate labels and whitespace', () => {
  const native = structuredClone(frame)
  native.labels[1].visible = false
  assert.deepEqual(compareLayout(frame, native, ['Two']).errors, ['UIKit missing visible Two'])
  native.labels.push({ ...frame.labels[1], text: ' Two ' })
  assert.equal(compareLayout(frame, native, ['Two']).errors.length, 0)
  assert.ok(compareLayout(frame, { ...native, labels: [] }).errors.length)
  assert.ok(compareLayout(frame, undefined).errors.length)
})
