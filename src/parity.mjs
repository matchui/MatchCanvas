#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { spawnSync } from 'node:child_process'
import { compareLayout, measureCanvas } from './layout-parity.mjs'

const { values: o } = parseArgs({
  options: {
    project: { type: 'string', default: process.cwd() },
    app: { type: 'string' },
    match: { type: 'string' },
    port: { type: 'string', default: '4191' },
    widths: { type: 'string', default: '390,320,430' },
    only: { type: 'string' },
    strict: { type: 'boolean' },
    out: { type: 'string' },
  },
})
const project = path.resolve(o.project),
  app = o.app
if (!app || !/^[\w-]+$/.test(app)) throw Error('Provide --app <name>')
const dev = path.resolve(o.match || path.resolve(project, '../Match'), 'packages/dev')
const { comparePngs } = await import(pathToFileURL(path.join(dev, 'parity-diff.mjs')))
const out = path.resolve(o.out || path.join(project, 'build/parity', app))
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const fixtures = read(path.join(project, 'fixtures', app + '.json')).cases
const cases = o.only ? o.only.split(',').map((id) => fixtures.find((c) => c.name === id)) : fixtures
if (!cases.length || cases.some((c) => !c || !/^[\w.-]+$/.test(c.name)))
  throw Error('Missing or invalid fixture')
const modules = createRequire(path.join(project, 'package.json'))
const { chromium } = modules(
  modules.resolve('playwright-core', { paths: [project, path.resolve(project, '../onlyTrails/web')] }),
)
const widths = o.widths.split(',').map(Number)
const presets = { 320: ['phone-sm', 693], 390: ['phone', 844], 430: ['phone-lg', 932] }
const rows = []
const served = await fetch('http://127.0.0.1:' + Number(o.port) + '/api/bundle/' + app + '.js')
if (
  !served.ok ||
  !Buffer.from(await served.arrayBuffer()).equals(
    fs.readFileSync(path.join(project, 'apps', app, 'ios/Resources', app + '.js')),
  )
)
  throw Error('Rebuild the app. Canvas and UIKit must load the same bundle.')
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
})
try {
  const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 1440, height: 1150 } })
  await page.goto('http://127.0.0.1:' + Number(o.port), { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.mc-artboard')
  if ((await page.inputValue('#ctrl-platform')) !== 'ios')
    await page.selectOption('#ctrl-platform', 'ios', { force: true })
  await page.addStyleTag({
    content: '.mc-pill,.mc-drawer,.mc-comment-overlay,.mc-matrix{display:none!important}',
  })
  for (const width of widths) {
    if (!presets[width]) throw Error('Unsupported width ' + width)
    const [preset, height] = presets[width],
      dir = path.join(out, String(width))
    const run = spawnSync(
      process.execPath,
      [
        path.join(dev, 'ios-uikit/run.mjs'),
        '--app',
        app,
        '--project',
        project,
        '--renderer',
        'uikit',
        '--phone-insets',
        '--out',
        dir,
        '--width',
        String(width),
        '--height',
        String(height),
        '--only',
        cases.map((c) => c.name).join(','),
      ],
      { stdio: 'inherit' },
    )
    if (run.status !== 0) throw Error('Native checks failed at ' + width + 'pt')
    const reports = read(path.join(dir, 'uikit/report.json'))
    if ((await page.inputValue('#ctrl-width')) !== preset)
      await page.selectOption('#ctrl-width', preset, { force: true })
    for (const c of cases) {
      const state = await page.evaluate(
        ([app, name]) => window.__matchCanvasShot.prepare(app, name, { parity: true }),
        [app, c.name],
      )
      const target = page.locator('[data-parity-target]')
      await target.evaluate(async (el) => {
        await document.fonts.ready
        await Promise.all([...el.querySelectorAll('img')].map((i) => i.decode().catch(() => {})))
      })
      const web = { ...state, ...(await target.evaluate(measureCanvas)) }
      if (web.width !== width || web.height !== height)
        throw Error('Unexpected Canvas viewport ' + web.width + '×' + web.height)
      const a = path.join(dir, c.name + '.png'),
        b = path.join(dir, 'uikit', c.name + '.png')
      await target.screenshot({ path: a, animations: 'disabled' })
      fs.writeFileSync(path.join(dir, c.name + '.json'), JSON.stringify(web, null, 2))
      const native = reports.find((r) => r.name === c.name)
      const row = { name: c.name, width, ...compareLayout(web, native, c.expectVisible) }
      for (const w of state.warnings)
        if (['overflow-x', 'text-overflow', 'layout-overlap'].includes(w.kind)) row.errors.push(w.msg)
      // Catalyst can export 16-bit, wide-gamut PNGs. Let Chrome color-manage
      // both sources into the same 8-bit sRGB space at the same logical scale.
      const normalized = await page.evaluate(
        async ({ source, w, h }) => {
          const img = new Image()
          img.src = 'data:image/png;base64,' + source
          await img.decode()
          if (img.width * h !== img.height * w) throw Error('Native viewport aspect ratio mismatch')
          const canvas = document.createElement('canvas')
          canvas.width = w * 2
          canvas.height = h * 2
          canvas.getContext('2d', { colorSpace: 'srgb' }).drawImage(img, 0, 0, canvas.width, canvas.height)
          return canvas.toDataURL().split(',')[1]
        },
        { source: fs.readFileSync(b).toString('base64'), w: width, h: height },
      )
      const normalizedPath = path.join(dir, c.name + '.srgb.png')
      fs.writeFileSync(normalizedPath, Buffer.from(normalized, 'base64'))
      row.pixels = comparePngs(a, normalizedPath)
      fs.unlinkSync(normalizedPath)
      if (String(row.pixels.fastSize) !== String(row.pixels.nativeSize))
        row.errors.push('Screenshot dimensions differ')
      if (row.pixels.maePct > 10) row.review.push('Mean RGB difference above 10%')
      rows.push(row)
    }
  }
} finally {
  await browser.close()
}
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(rows, null, 2))
const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const failures = rows.filter((r) => r.errors.length),
  reviews = rows.filter((r) => r.review.length)
for (const row of rows) for (const error of row.errors) console.error(row.name, row.width, error)
const summary =
  rows.length + ' comparisons · ' + failures.length + ' failed · ' + reviews.length + ' for review'
const html =
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(app)} · Match parity</title><style>body{background:#111413;color:white;font:16px/1.5 system-ui;margin:auto;max-width:840px;padding:24px}h1,a{color:#ceff50}a{display:inline-block;margin-right:12px}section{border-top:1px solid #555;margin-top:32px}div{display:grid;grid-template-columns:1fr 1fr;gap:10px}figure{margin:0}img{width:100%;display:block}li{color:#ffd293}b{color:#ff9685}</style>
<h1>${esc(app)} · Match parity</h1><p>${summary}</p><p>Canvas and Mac Catalyst. Positions use logical points after subtracting the common vertical offset. Pixel scores include system chrome and are diagnostic.</p>` +
  rows.map((r, i) => '<a href="#r' + i + '">' + esc(r.name) + ' ' + r.width + '</a>').join('') +
  rows
    .map(
      (r, i) =>
        `<section id="r${i}"><h2>${esc(r.name)} · ${r.width} pt</h2><p>${r.matched || 0} unique labels · Mean RGB difference ${r.pixels.maePct}% · Vertical offset ${r.offsetY ?? '—'} pt</p><b>${esc(r.errors.join(' · '))}</b><ul>${r.review.map((t) => '<li>' + esc(t) + '</li>').join('')}</ul><div><figure>Canvas<img loading="lazy" src="${r.width}/${r.name}.png"></figure><figure>UIKit<img loading="lazy" src="${r.width}/uikit/${r.name}.png"></figure></div></section>`,
    )
    .join('')
fs.writeFileSync(path.join(out, 'index.html'), html)
console.log(summary, path.join(out, 'index.html'))
if (failures.length || (o.strict && reviews.length)) process.exitCode = 1
