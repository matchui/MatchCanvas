import fs from 'node:fs'
import path from 'node:path'
import { launchChrome } from './browser.mjs'

/**
 * A picture of each comment: its artboard in the view it was written in, with the reviewer's mark
 * drawn on it and the text beside it. Taken as the comment arrives, so it shows the design the
 * reviewer saw. A picture made after the bundle changed is saved as <id>.later.png and says so.
 */
export function createPictures({ dir, project, url, currentVersion }) {
  const inFlight = new Map()
  let queue = Promise.resolve()
  let browser = null
  let idle = null

  const fileOf = (id, later) => path.join(dir, id + (later ? '.later.png' : '.png'))
  const saved = (id) => [false, true].map((later) => ({ file: fileOf(id, later), later })).find((p) => fs.existsSync(p.file)) || null

  async function shoot(c) {
    const version = currentVersion(c.screenId)
    if (version === null) throw new Error(`screen "${c.screenId}" is no longer in the project`)
    clearTimeout(idle)
    if (!browser?.isConnected()) browser = await launchChrome(project)
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(20_000)
    try {
      // Only this comment, shown as open, so no other mark covers the design.
      await page.route('**/api/comments**', (route) => route.fulfill({ json: { cursor: 0, comments: [{ ...c, status: 'open' }] } }))
      await page.goto(url + '/?matrix=off')
      const card = page.locator('#comments-list .mc-c-card')
      await card.waitFor({ state: 'attached' })
      // The canvas's own "go to comment" restores the theme, language, device and case.
      await card.evaluate((el) => el.click())
      const board = page.locator('.mc-artboard[data-artboard-id=' + JSON.stringify(c.artboardId) + ']')
      await board.locator('.mc-artboard-canvas .match-root').first().waitFor()
      if (typeof c.x === 'number') await board.locator('.mc-pin').first().waitFor({ state: 'attached' })
      await page.evaluate(async () => {
        await document.fonts.ready
        await Promise.all([...document.images].map((i) => i.decode().catch(() => {})))
      })
      // Pan the board to the left edge, leaving room for the comment beside it.
      await page.evaluate((id) => {
        const r = document.querySelector('.mc-artboard[data-artboard-id=' + JSON.stringify(id) + '] .mc-artboard-canvas').getBoundingClientRect()
        document.querySelector('.mc-viewport').dispatchEvent(new WheelEvent('wheel', { deltaX: r.left - 24, deltaY: r.top - 24, bubbles: true, cancelable: true }))
      }, c.artboardId)
      await page.waitForTimeout(500) // the pan and the glass filters settle
      const later = Boolean(c.version && c.version !== version)
      const clip = await board.locator('.mc-artboard-canvas').evaluate((el, { title, text, note }) => {
        for (const o of document.querySelectorAll('.mc-pill, .mc-drawer, .mc-composer')) o.style.display = 'none'
        for (const o of document.querySelectorAll('.mc-artboard')) if (!o.contains(el)) o.style.visibility = 'hidden'
        const r = el.getBoundingClientRect()
        const box = document.createElement('div')
        box.style.cssText = 'position:fixed;z-index:9999;width:300px;box-sizing:border-box;padding:16px;border-radius:14px;background:#fff;color:#111;font:16px/1.4 system-ui;white-space:pre-wrap;overflow-wrap:anywhere;box-shadow:0 2px 14px #0003'
        box.style.left = Math.min(r.right + 20, innerWidth - 312) + 'px'
        box.style.top = Math.max(r.top, 12) + 'px'
        const head = document.createElement('div')
        head.style.cssText = 'font-size:12px;color:#777;margin-bottom:6px'
        head.textContent = title
        box.append(head, text)
        if (note) {
          const n = document.createElement('div')
          n.style.cssText = 'font-size:12px;color:#b4532a;margin-top:10px'
          n.textContent = note
          box.append(n)
        }
        document.body.append(box)
        const b = box.getBoundingClientRect()
        const x = Math.max(0, r.left - 16), y = Math.max(0, Math.min(r.top, b.top) - 16)
        return { x, y, width: Math.min(innerWidth, b.right + 12) - x, height: Math.min(innerHeight, Math.max(r.bottom, b.bottom) + 16) - y }
      }, {
        title: '#' + c.number + ' · ' + (c.fragmentId || c.screenId) + (c.caseName ? ' · ' + c.caseName : ''),
        text: c.text,
        note: later ? 'The design changed after this comment was written.' : '',
      })
      const png = await page.screenshot({ clip })
      fs.mkdirSync(dir, { recursive: true })
      const ignore = path.join(dir, '.gitignore')
      if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n')
      const file = fileOf(c.id, later)
      fs.writeFileSync(file, png)
      return { file, later }
    } finally {
      await page.close().catch(() => {})
      idle = setTimeout(() => { browser?.close().catch(() => {}); browser = null }, 30_000)
      idle.unref()
    }
  }

  /** The comment's picture, taken now if there is none. Rejects when it can't be drawn. */
  function get(c) {
    const have = saved(c.id)
    if (have) return Promise.resolve(have)
    if (!inFlight.has(c.id)) {
      const job = queue.then(() => shoot(c))
      queue = job.catch(() => {})
      inFlight.set(c.id, job)
      job.finally(() => inFlight.delete(c.id)).catch(() => {})
    }
    return inFlight.get(c.id)
  }

  async function remove(id) {
    await inFlight.get(id)?.catch(() => {})
    for (const later of [false, true]) fs.rmSync(fileOf(id, later), { force: true })
  }

  return { get, remove }
}
