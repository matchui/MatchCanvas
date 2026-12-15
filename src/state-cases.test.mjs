import assert from 'node:assert/strict'
import test from 'node:test'
import { listStates, evaluateState } from '../ui/state-cases.js'

const bundle = `globalThis.__matchBundle = {
  id: 'example',
  createSession() {
    let count = 0, theme
    return {
      setConfig(key, value) { if (key === 'env') theme = JSON.parse(value).scheme; return true },
      update() { return true },
      tap(action) { if (action !== 'increment') return false; count++; return true },
      commandsJson() { return '[]' },
      screenJson(part) { return JSON.stringify({body:[{id:'value',t:'text',v:theme + '-' + part + '-' + count}]}) }
    }
  }
}`
const run = (cases, fragments) => listStates({ screens: [{ id: 'example', bundle, cases }], fragments }).map(row => {
  try { return evaluateState(row, { companions: () => ['foot'] }) }
  catch (error) { return { error: error.message } }
})

test('companions share post-tap state, while themes and cases start fresh', () => {
  const rows = run([{ name:'one', part:'head', taps:[['increment']] }, { name:'two', part:'head' }])
  assert.deepEqual(rows.map(r => r.parts.foot.body[0].v), ['light-foot-1', 'dark-foot-1', 'light-foot-0', 'dark-foot-0'])
  assert.equal(rows[0].screen.body[0].v, 'light-head-1')
})

test('named fragments retain the parent screen and report absent nodes', () => {
  const rows = run([{ name:'main' }], ['value', 'gone'].map(nodeId => ({ screenId:'example', id:nodeId, caseName:'main', nodeId })))
  assert.equal(rows[2].screen.body[0].id, 'value')
  assert.match(rows[4].error, /Missing fragment #gone/)
})

test('an unexpected refusal is isolated to its case', () => {
  const rows = run([{ name:'broken', taps:[['unknown']] }, { name:'expected', taps:[['unknown','','refused']] }])
  assert.match(rows[0].error, /Unexpected tap/)
  assert.equal(rows[2].error, undefined)
})
