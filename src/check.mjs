#!/usr/bin/env node
// Headless render check: starts Match Canvas on a free port, renders every artboard in every
// fixture case in Chrome, and fails when any of them has a render error (unknown node, missing
// icon or string, raw placeholder, undefined/NaN in text, a fragment whose node is gone, a throw).
// Every case is also drawn in the long-text matrix (ui/matrix.js: en, dark, de, th, w320, big, the
// set `match-dev fast --matrix` uses) and fails on that audit too: a missing key, a raw
// placeholder, a missing icon, or text that overflows or is cut off, each named by its variant.
//
//   node src/check.mjs [--project ../onlyTrails] [--platform ios|android] [--matrix de,th|off] [--json]
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
const project = path.resolve(opt('project', process.env.MATCH_PROJECT || path.join(here, '../../onlyTrails')))
const platform = opt('platform', 'ios')

async function loadPlaywright() {
  const candidates = [
    path.join(project, 'node_modules/playwright-core/index.mjs'),
    path.join(project, 'web/node_modules/playwright-core/index.mjs'),
    ...(fs.existsSync(path.join(os.homedir(), '.nvm/versions/node')) ? fs.readdirSync(path.join(os.homedir(), '.nvm/versions/node'), { withFileTypes: true }) : []).flatMap((d) =>
      d.isDirectory() ? [path.join(os.homedir(), '.nvm/versions/node', d.name, 'lib/node_modules/agent-browser/node_modules/playwright-core/index.mjs')] : []),
  ]
  for (const c of candidates) if (fs.existsSync(c)) return import('file://' + c)
  return createRequire(import.meta.url)('playwright-core')
}

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)) }) })

const port = await freePort()
const server = spawn(process.execPath, [path.join(here, 'server.mjs'), '--project', project, '--port', String(port)], { stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise((res, rej) => {
  server.stdout.on('data', (b) => { if (String(b).includes('MatchCanvas')) res() })
  server.on('exit', (c) => rej(new Error('server exited ' + c)))
})
let failed = 0
try {
  const { chromium } = await loadPlaywright()
  const executablePath = process.env.MATCH_DEV_CHROME || process.env.CHROME_PATH
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
  // deviceScaleFactor 2, as the fast loop's harness (and a Retina screen): the renderer's SF Symbol
  // images carry a 3x srcset, and at 1x Chrome would draw them at three times their size.
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, hasTouch: argv.includes('--comments') })
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)))
  if (argv.includes('--comments')) {
    const { checkComments } = await import('./check-comments.mjs')
    try {
      await checkComments(page, `http://127.0.0.1:${port}`, opt('comments', ''))
      if (pageErrors.length) throw Error(pageErrors.join('\n'))
      console.log('Canvas comment check passed')
    } finally {
      await browser.close()
    }
  } else if (argv.includes('--glass')) {
    const [screen, fixture] = opt('glass', '').split('/')
    const out = opt('out', '')
    for (const theme of ['light', 'dark']) {
      const query = new URLSearchParams({ screen, case: fixture, focus: '1', platform: 'ios', theme })
      await page.goto(`http://127.0.0.1:${port}/states?${query}`)
      const phone = page.locator('.mc-phone-screen')
      await phone.locator('.m-liquid-layer').first().waitFor({ timeout: 6000 })
      await page.evaluate(() => document.fonts.ready)
      const report = await phone.evaluate(root => {
        const surfaces = [...root.querySelectorAll('.m-liquid')]
        const errors = []
        for (const el of surfaces) {
          const layer = el.querySelector(':scope > .m-liquid-layer')
          const filter = document.getElementById(el.dataset.glass)
          if (!filter?.querySelector('feDisplacementMap') || !getComputedStyle(layer, '::before').backdropFilter.includes(el.dataset.glass)) errors.push('Missing refraction')
          if (el.parentElement.closest('.m-liquid')) errors.push('Nested material')
        }
        return { theme: root.dataset.theme, surfaces: surfaces.length, errors }
      })
      console.log(report)
      if (report.theme !== theme || report.errors.length || !report.surfaces) failed++
      if (out) {
        await phone.screenshot({ path: path.join(out, theme + '.png') })
        // A uniform background cannot reveal displacement. Use a known stripe
        // pattern behind the same controls for a second optical check.
        await page.addStyleTag({ content: `.mc-state-body .surface.page {
          background: repeating-linear-gradient(55deg, #1671cd 0 18px, #f7d64f 18px 36px, #ed6a50 36px 54px) !important;
        }` })
        await phone.screenshot({ path: path.join(out, theme + '-stripes.png') })
      }
    }
    if (pageErrors.length) { console.error(pageErrors); failed++ }
    await browser.close()
  } else if (argv.includes('--states')) {
    const start = performance.now()
    const params = new URLSearchParams({ platform, q: opt('filter', '') })
    await page.goto(`http://127.0.0.1:${port}/states?${params}`)
    const result = await page.evaluate(() => window.checkAll())
    await browser.close()
    result.errors = pageErrors
    result.elapsedMs = Math.round(performance.now() - start)
    failed = pageErrors.length + result.failures.length
    if (!argv.includes('--details')) result.warnings = result.warnings.reduce((n, w) => n + w.messages.length, 0)
    console.log(JSON.stringify(result, null, 2))
  } else {
    const matrix = opt('matrix', '')
    await page.goto(`http://127.0.0.1:${port}/?platform=${platform}${matrix ? '&matrix=' + encodeURIComponent(matrix) : ''}`, { waitUntil: 'load' })
    await page.waitForFunction(() => typeof window.__matchCanvasCheckAll === 'function' && document.querySelectorAll('.mc-artboard').length > 0, null, { timeout: 60000 })
    const run = await page.evaluate(() => window.__matchCanvasCheckAll())
    // A second pass over unchanged sources: every matrix variant must come from the cache.
    const again = argv.includes('--twice') ? await page.evaluate(() => window.__matchCanvasCheckAll()) : null
    await browser.close()
    const all = [...run.failures, ...pageErrors.map((e) => ({ artboard: '(page)', caseName: '', variant: '', errors: [e] }))]
    failed = all.length
    if (argv.includes('--json')) console.log(JSON.stringify({ ...run, failures: all }, null, 2))
    else {
      for (const r of all) console.log(`✕ ${r.artboard}${r.caseName ? ' · ' + r.caseName : ''}${r.variant ? ' · [' + r.variant + ']' : ''}\n    ${r.errors.join('\n    ')}`)
      const byVariant = {}
      for (const r of all) byVariant[r.variant || 'artboard'] = (byVariant[r.variant || 'artboard'] || 0) + 1
      console.log(`\n${run.cases} artboard cases · matrix ${run.variants.join(', ') || 'off'}: ${run.matrixRendered} rendered, ${run.matrixCached} from cache · ${(run.ms / 1000).toFixed(1)} s`)
      if (again) console.log(`second pass (nothing changed): ${again.matrixRendered} rendered, ${again.matrixCached} from cache · ${(again.ms / 1000).toFixed(1)} s`)
      console.log(failed ? `${failed} failure(s): ${Object.entries(byVariant).map(([k, n]) => `${k} ${n}`).join(', ')}` : 'no render errors')
    }
  }
} finally {
  server.kill()
}
process.exit(failed ? 1 : 0)
