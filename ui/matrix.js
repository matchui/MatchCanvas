// Long-text matrix: every case Canvas shows is also drawn by the quick web renderer in the
// variants that stress text (long German words, Thai, large text, a 320 pt phone, dark), and
// audited for words that do not fit. It is the same render and audit as the project's fast loop,
// `match-dev fast <id> --matrix` (match/packages/dev/match-dev.mjs buildFastItems for the
// variants, fast-render.mjs HARNESS_HTML for the harness and the audit), run in this page instead
// of a second headless browser, so the results match what that command reports.
import { renderMatchScreen } from '/match/renderer.js'

/** `match-dev fast --matrix`'s variants, in its order. A project overrides them in match-canvas.json "matrix". */
export const DEFAULT_MATRIX = [
  { tag: 'en', locale: 'en', theme: 'light', width: 390, big: false },
  { tag: 'dark', locale: 'en', theme: 'dark', width: 390, big: false },
  { tag: 'de', locale: 'de', theme: 'light', width: 390, big: false },
  { tag: 'th', locale: 'th', theme: 'light', width: 390, big: false },
  { tag: 'w320', locale: 'en', theme: 'light', width: 320, big: false },
  { tag: 'big', locale: 'en', theme: 'light', width: 390, big: true },
]

// Rendered variants, content-addressed: (platform, variant, hash of the evaluated screen + catalog).
// A save that leaves a case's screen unchanged finds every variant here and renders nothing.
const cache = new Map()
const inflight = new Map() // key -> Promise of a render another call started
const CACHE_MAX = 6000
export const matrixStats = { rendered: 0, cached: 0, ms: 0 }

let host = null
function offscreenHost() {
  if (host?.isConnected) return host
  host = document.createElement('div')
  host.className = 'mc-matrix-host'
  host.setAttribute('aria-hidden', 'true')
  // Off the page but laid out and visible to getComputedStyle, with no transform above it, so the
  // audit measures CSS pixels exactly as the fast harness does.
  Object.assign(host.style, { position: 'absolute', left: '-40000px', top: '0', width: '1024px', pointerEvents: 'none', contain: 'layout style' })
  document.body.append(host)
  return host
}

// requestAnimationFrame, but a background tab (where frames stop) still finishes.
const frame = () => new Promise((r) => { let done = false; const go = () => { if (!done) { done = true; r() } }; requestAnimationFrame(go); setTimeout(go, 80) })

/** cyrb53: a fast 53-bit string hash. */
export function hashString(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** The fast harness's DOM & layout audit (fast-render.mjs), on one rendered variant root. */
function auditRoot(rootEl) {
  const rootRect = rootEl.getBoundingClientRect()
  const fullText = rootEl.innerText || rootEl.textContent || ''
  const missingKeys = [...fullText.matchAll(/⟦([^⟧]+)⟧/g)].map((m) => m[1])
  const rawPlaceholders = [...fullText.matchAll(/%(?:\d+\$)?[@dsf]/g)].map((m) => m[0])
  const missingIcons = [...rootEl.querySelectorAll('.m-icon-missing')].map((e) => e.textContent)

  const overflows = []
  const rootRight = rootRect.right + 1.5
  const rootLeft = rootRect.left - 1.5
  for (const el of rootEl.querySelectorAll('.m-text, .m-num, .m-btn, .m-stat, .m-card, .m-chip, .m-tab, .m-choice-item')) {
    const st = getComputedStyle(el)
    if (st.display === 'none' || st.visibility === 'hidden') continue
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    // A maxLines:1 text truncates with an ellipsis on purpose on every platform; that is the design.
    const intentionalEllipsis = st.textOverflow === 'ellipsis' && st.overflowX === 'hidden'
    if (!intentionalEllipsis && el.scrollWidth > el.clientWidth + 2 && st.overflowX !== 'auto' && st.overflowX !== 'scroll') {
      overflows.push({
        cls: el.className,
        id: el.closest('[data-match-id]')?.dataset.matchId || null,
        text: (el.textContent || '').trim().slice(0, 48),
        scrollW: Math.round(el.scrollWidth),
        clientW: Math.round(el.clientWidth),
      })
    } else if ((r.right > rootRight || r.left < rootLeft) && !el.closest('.m-hscroll')) {
      const scrollable = el.parentElement?.closest('.m-tabs, .m-hscroll')
      if (scrollable && ['auto', 'scroll'].includes(getComputedStyle(scrollable).overflowX)) continue
      overflows.push({
        cls: el.className,
        id: el.closest('[data-match-id]')?.dataset.matchId || null,
        text: (el.textContent || '').trim().slice(0, 48),
        clipPx: Math.round(Math.max(r.right - rootRect.right, rootRect.left - r.left)),
      })
    }
  }
  return {
    width: Math.round(rootRect.width),
    height: Math.ceil(rootRect.height),
    missingKeys: [...new Set(missingKeys)],
    rawPlaceholders: [...new Set(rawPlaceholders)],
    missingIcons: [...new Set(missingIcons)],
    overflows: overflows.slice(0, 12),
  }
}

/** One line per problem, so a badge tooltip and the check both read it. */
function issuesOf(audit) {
  const out = []
  for (const k of audit.missingKeys) out.push(`missing key ⟦${k}⟧`)
  for (const p of audit.rawPlaceholders) out.push(`raw placeholder ${p}`)
  for (const i of audit.missingIcons) out.push(`missing icon: ${i}`)
  for (const o of audit.overflows) {
    const what = `${String(o.cls).split(' ').filter((c) => c !== 'm-text').join('.') || 'text'}${o.id ? '#' + o.id : ''} "${o.text}"`
    out.push(o.clipPx !== undefined ? `overflow: ${what} sticks out ${o.clipPx}px` : `truncated: ${what} needs ${o.scrollW}px, has ${o.clientW}px`)
  }
  return out
}

/**
 * Render (or find in the cache) every variant of one evaluated screen.
 * Returns [{ variant, node, audit, issues, cached }] in variant order. Calls made together share
 * their frame waits, and two calls for the same content render it once.
 */
export async function renderMatrix(screen, { catalog, catalogRev = 0, platform = 'ios', variants, localesMeta = [] }) {
  const t0 = performance.now()
  const json = JSON.stringify(screen)
  const h = hashString(json) + '.' + hashString(json, 7) + '.' + catalogRev
  const mine = []
  const pending = variants.map((v) => {
    const key = `${platform}|${v.tag}|${v.locale}|${v.theme}|${v.width}|${v.big ? 1 : 0}|${h}`
    const hit = cache.get(key)
    if (hit) {
      cache.delete(key) // refresh LRU order
      cache.set(key, hit)
      matrixStats.cached++
      return { variant: v, ...hit, cached: true }
    }
    const flying = inflight.get(key)
    if (flying) {
      matrixStats.cached++
      return flying.then((value) => ({ variant: v, ...value, cached: true }))
    }
    const loc = localesMeta.find((l) => l.code === v.locale)
    const root = document.createElement('div')
    root.className = 'match-root mc-matrix-root'
    // fast-render.mjs HARNESS_HTML's #render-root, set as __renderBatchItem sets it.
    Object.assign(root.style, { padding: '16px', background: 'var(--m-bg)', color: 'var(--m-ink)', display: 'block', boxSizing: 'border-box', width: `${v.width}px` })
    root.setAttribute('data-theme', v.theme)
    root.setAttribute('data-platform', platform)
    root.setAttribute('data-mode', 'parity')
    root.setAttribute('dir', loc?.dir === 'rtl' ? 'rtl' : 'ltr')
    // iOS accessibility2 is ~1.65x; Android big fontScale=2.0x (as the fast harness)
    root.style.setProperty('--m-scale', String(v.big ? (platform === 'android' ? 1.85 : 1.65) : 1))
    offscreenHost().append(root)
    const entry = { key, root, res: null, error: null, resolve: null }
    entry.draw = () => {
      try {
        entry.res = renderMatchScreen(JSON.parse(json), {
          catalog, locale: v.locale, container: root, footContainer: null, platform, slotMode: 'parity', inlineFoot: true, hidePeekDivider: true,
        })
      } catch (e) {
        entry.error = String(e?.message || e)
      }
    }
    entry.draw()
    const p = new Promise((r) => { entry.resolve = r })
    inflight.set(key, p)
    mine.push(entry)
    return p.then((value) => ({ variant: v, ...value, cached: false }))
  })
  if (mine.length) {
    // An icon drawn from an SF Symbol image has no size until the image arrives, and the renderer
    // decides `fit: "stack"` rows while it draws: a row measured with an empty icon stays side by side
    // and overflows once the icon lands, or not, depending on the image cache. So a render that met
    // an image still loading waits for it (capped) and draws again, now with every icon at its size.
    const loading = mine.filter((e) => [...e.root.querySelectorAll('img')].some((i) => !i.complete))
    if (loading.length) {
      const imgs = loading.flatMap((e) => [...e.root.querySelectorAll('img')].filter((i) => !i.complete))
      await Promise.race([Promise.all(imgs.map((i) => i.decode().catch(() => {}))), new Promise((r) => setTimeout(r, 2000))])
      for (const e of loading) { e.error = null; e.draw() }
    }
    // Two frames so adaptive measurements settle, then the measures, then one more (as the harness).
    await frame(); await frame()
    for (const e of mine) e.res?.runMeasures?.()
    await frame()
    for (const e of mine) {
      const audit = e.error ? { width: 0, height: 0, missingKeys: [], rawPlaceholders: [], missingIcons: [], overflows: [] } : auditRoot(e.root)
      const value = { node: e.root, audit, issues: e.error ? [`threw: ${e.error}`] : issuesOf(audit) }
      e.root.remove()
      cache.set(e.key, value)
      inflight.delete(e.key)
      matrixStats.rendered++
      e.resolve(value)
    }
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
  }
  const out = await Promise.all(pending)
  matrixStats.ms += performance.now() - t0
  return out
}

/** The variants this page renders: the project's list (or the default), filtered by ?matrix=tag,tag|off and to locales the project ships. */
export function resolveMatrixVariants(projectMatrix, localesMeta) {
  if (projectMatrix === false) return []
  let list = Array.isArray(projectMatrix) && projectMatrix.length ? projectMatrix : DEFAULT_MATRIX
  list = list.map((v) => ({ locale: 'en', theme: 'light', width: 390, big: false, ...v, tag: v.tag || [v.locale, v.theme, v.width, v.big && 'big'].filter(Boolean).join('-') }))
  const q = new URLSearchParams(location.search).get('matrix')
  if (q === 'off' || q === '0' || q === 'false') return []
  if (q) { const tags = new Set(q.split(',')); list = list.filter((v) => tags.has(v.tag)) }
  const codes = new Set(localesMeta.map((l) => l.code))
  return codes.size ? list.filter((v) => codes.has(v.locale)) : list.filter((v) => v.locale === 'en')
}
