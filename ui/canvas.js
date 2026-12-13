import { renderMatchScreen } from '/match/renderer.js'
import { createCommentsController } from './comments-ui.js'

const $ = (id) => document.getElementById(id)

// ── Global State ──────────────────────────────────────────────────────────
let workspace = null
let catalog = {}
let localesMeta = []
let emergencyNumbersRaw = null

const bundleCache = new Map()
const fixtureCache = new Map()
const artboardInstances = new Map() // artboardId -> runtime state

const DEVICE_PRESETS = {
  'phone-sm': { w: 320, h: 693, kind: 'phone', label: 'Phone SE' },
  phone: { w: 390, h: 844, kind: 'phone', label: 'Phone' },
  'phone-lg': { w: 430, h: 932, kind: 'phone', label: 'Phone Max' },
  foldable: { w: 674, h: 841, kind: 'foldable', label: 'Foldable' },
  'ipad-portrait': { w: 768, h: 1024, kind: 'tablet', label: 'iPad Portrait' },
  'ipad-landscape': { w: 1024, h: 768, kind: 'tablet', label: 'iPad Landscape' },
}

const view = {
  x: 40,
  y: 24,
  scale: 0.62,
  tool: 'interact', // interact | comment | draw | pick
  section: 'all',   // all | screens | fragments
  search: '',
  platform: 'ios',
  theme: 'light',
  locale: 'en',
  device: 'phone',
  width: 390,
  height: 844,
  big: false,
  parity: false,
  selectedId: null,
  collapsed: new Set(), // artboardIds folded back to one case; every other artboard lays out all its fixture cases
  compareId: null,  // artboardId in Light/Dark/Cockpit compare strip
  nativeId: null,   // artboardId showing native renderer snapshots
}

// Every fixture case of a screen is laid out side by side unless the artboard was collapsed
// (or is showing the compare / native strip instead).
function fansOut(item) {
  return !item.facts && (item.cases?.length || 0) > 1 && !view.collapsed.has(item.id) &&
    view.compareId !== item.id && view.nativeId !== item.id
}

// ── Viewport Pan & Zoom (Figma / studio-kit controls) ─────────────────────
const viewportEl = $('viewport')
const stageEl = $('stage')
const gridBgEl = $('grid-bg')
const zoomBoxEl = $('zoom-box')

let spaceHeld = false
let zHeld = false
let dragState = null

let visRaf = 0
function scheduleVisibilityCheck() {
  if (visRaf) return
  visRaf = requestAnimationFrame(() => {
    visRaf = 0
    mountVisibleArtboards()
  })
}

function mountVisibleArtboards() {
  const pad = 650
  const vw = window.innerWidth
  const vh = window.innerHeight
  for (const inst of artboardInstances.values()) {
    if (inst.rendered || !inst.el) continue
    const r = inst.el.getBoundingClientRect()
    if (r.right >= -pad && r.left <= vw + pad && r.bottom >= -pad && r.top <= vh + pad) {
      inst.rendered = 'loading'
      renderArtboardContent(inst)
    }
  }
}

function applyTransform() {
  stageEl.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
  const spacing = Math.max(12, Math.min(44, 22 * view.scale))
  gridBgEl.style.backgroundSize = `${spacing}px ${spacing}px`
  gridBgEl.style.backgroundPosition = `${view.x % spacing}px ${view.y % spacing}px`
  $('zoom-reset').textContent = `${Math.round(view.scale * 100)}%`
  scheduleVisibilityCheck()
}

function zoomAt(factor, clientX, clientY) {
  const next = Math.max(0.14, Math.min(2.4, view.scale * factor))
  const ratio = next / view.scale
  view.x = clientX - (clientX - view.x) * ratio
  view.y = clientY - (clientY - view.y) * ratio
  view.scale = next
  applyTransform()
}

function fitRect(stageRect, padding = 90) {
  const vw = window.innerWidth - ($('comments-drawer').hidden ? 0 : 348)
  const vh = window.innerHeight - 120
  const s = Math.max(0.16, Math.min(1.15, Math.min((vw - padding * 2) / stageRect.w, (vh - padding * 2) / stageRect.h)))
  view.scale = s
  view.x = padding + (vw - padding * 2 - stageRect.w * s) / 2 - stageRect.x * s
  view.y = 70 + (vh - padding * 2 - stageRect.h * s) / 2 - stageRect.y * s
  applyTransform()
}

function fitAll() {
  const w = stageEl.scrollWidth || 1200
  const h = stageEl.scrollHeight || 900
  fitRect({ x: 0, y: 0, w, h }, 60)
}

function focusArtboard(artboardId) {
  const inst = artboardInstances.get(artboardId)
  if (!inst?.el) return
  selectArtboard(artboardId)
  const sr = stageEl.getBoundingClientRect()
  const ar = inst.el.getBoundingClientRect()
  const x = (ar.left - sr.left) / view.scale
  const y = (ar.top - sr.top) / view.scale
  const w = ar.width / view.scale
  const h = ar.height / view.scale
  fitRect({ x, y, w, h }, 72)
}

viewportEl.addEventListener('wheel', (ev) => {
  // Allow native scroll inside a phone viewport when in interact mode without Ctrl/Meta
  const innerScroll = ev.target.closest('.mc-screen-viewport')
  if (innerScroll && !ev.ctrlKey && !ev.metaKey && !spaceHeld && view.tool === 'interact' && view.scale >= 0.72) {
    const canScroll = innerScroll.scrollHeight > innerScroll.clientHeight + 2
    if (canScroll) return
  }
  ev.preventDefault()
  if (ev.ctrlKey || ev.metaKey) {
    zoomAt(Math.exp(-ev.deltaY / 260), ev.clientX, ev.clientY)
  } else {
    view.x -= ev.deltaX
    view.y -= ev.deltaY
    applyTransform()
  }
}, { passive: false })

viewportEl.addEventListener('pointerdown', (ev) => {
  if (ev.button === 1 || (ev.button === 0 && (spaceHeld || zHeld || ev.target === viewportEl || ev.target === stageEl || ev.target.classList.contains('mc-section') || ev.target.classList.contains('mc-row-track')))) {
    ev.preventDefault()
    viewportEl.setPointerCapture(ev.pointerId)
    dragState = {
      mode: zHeld ? 'zoom' : 'pan',
      startX: ev.clientX,
      startY: ev.clientY,
      lastX: ev.clientX,
      lastY: ev.clientY,
    }
    if (dragState.mode === 'pan') viewportEl.classList.add('panning', 'grabbing')
  }
})

viewportEl.addEventListener('pointermove', (ev) => {
  if (!dragState) return
  if (dragState.mode === 'pan') {
    view.x += ev.clientX - dragState.lastX
    view.y += ev.clientY - dragState.lastY
    dragState.lastX = ev.clientX
    dragState.lastY = ev.clientY
    applyTransform()
  } else if (dragState.mode === 'zoom') {
    const x = Math.min(dragState.startX, ev.clientX)
    const y = Math.min(dragState.startY, ev.clientY)
    const w = Math.abs(ev.clientX - dragState.startX)
    const h = Math.abs(ev.clientY - dragState.startY)
    Object.assign(zoomBoxEl.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` })
    zoomBoxEl.hidden = w < 6 && h < 6
  }
})

function endDrag(ev) {
  if (!dragState) return
  const d = dragState
  dragState = null
  viewportEl.classList.remove('grabbing')
  if (!spaceHeld) viewportEl.classList.remove('panning')
  zoomBoxEl.hidden = true

  if (d.mode === 'zoom') {
    const w = Math.abs(ev.clientX - d.startX)
    const h = Math.abs(ev.clientY - d.startY)
    if (w >= 12 && h >= 12) {
      const left = Math.min(d.startX, ev.clientX)
      const top = Math.min(d.startY, ev.clientY)
      fitRect({
        x: (left - view.x) / view.scale,
        y: (top - view.y) / view.scale,
        w: w / view.scale,
        h: h / view.scale,
      }, 24)
    } else {
      zoomAt(ev.altKey ? 0.65 : 1.5, ev.clientX, ev.clientY)
    }
  }
}
viewportEl.addEventListener('pointerup', endDrag)
viewportEl.addEventListener('pointercancel', endDrag)

// ── Keyboard Shortcuts (Figma / studio-kit) ───────────────────────────────
function isTyping(target) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
}

window.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault()
    $('search').focus()
    $('search').select()
    return
  }
  if (isTyping(ev.target) || commentsCtrl.isComposing()) return

  if (ev.code === 'Space') {
    ev.preventDefault()
    spaceHeld = true
    viewportEl.classList.add('panning')
  } else if (ev.code === 'KeyZ' && !ev.metaKey && !ev.ctrlKey) {
    zHeld = true
    viewportEl.classList.add('zoom-tool')
  } else if (ev.key === 'v' || ev.key === 'V') setTool('interact')
  else if (ev.key === 'c' || ev.key === 'C') setTool('comment')
  else if (ev.key === 'd' || ev.key === 'D') setTool('draw')
  else if (ev.key === 'e' || ev.key === 'E') setTool('pick')
  else if (ev.key === 'Escape') setTool('interact')
  else if (ev.shiftKey && ev.code === 'Digit0') { view.scale = 1; applyTransform() }
  else if (ev.shiftKey && ev.code === 'Digit1') fitAll()
  else if (ev.shiftKey && ev.code === 'Digit2' && view.selectedId) focusArtboard(view.selectedId)
  else if (ev.key === '=' || ev.key === '+') zoomAt(1.22, window.innerWidth / 2, window.innerHeight / 2)
  else if (ev.key === '-' || ev.key === '_') zoomAt(1 / 1.22, window.innerWidth / 2, window.innerHeight / 2)
})

window.addEventListener('keyup', (ev) => {
  if (ev.code === 'Space') {
    spaceHeld = false
    viewportEl.classList.remove('panning', 'grabbing')
  } else if (ev.code === 'KeyZ') {
    zHeld = false
    viewportEl.classList.remove('zoom-tool')
  }
})

// ── Match JSX Bundle Execution in Browser ─────────────────────────────────
async function loadBundle(screenId) {
  if (bundleCache.has(screenId)) return bundleCache.get(screenId)
  const code = await fetch(`/api/bundle/${screenId}.js?t=${Date.now()}`).then((r) => {
    if (!r.ok) throw new Error(`Missing bundle for ${screenId}`)
    return r.text()
  })
  const sandbox = {}
  new Function('globalThis', code)(sandbox)
  const bundle = sandbox.__matchBundle
  if (!bundle || typeof bundle.createSession !== 'function') {
    throw new Error(`Bundle ${screenId} did not export __matchBundle`)
  }
  bundleCache.set(screenId, bundle)
  return bundle
}

async function loadFixture(screenId) {
  if (fixtureCache.has(screenId)) return fixtureCache.get(screenId)
  const fx = await fetch(`/api/fixture/${screenId}?t=${Date.now()}`).then((r) => r.json())
  fixtureCache.set(screenId, fx)
  return fx
}

function findNodeById(node, targetId) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNodeById(item, targetId)
      if (found) return found
    }
    return null
  }
  if (node.id === targetId) return node
  for (const key of ['lead', 'peek', 'body', 'foot', 'c', 'btns', 'dialog', 'sheet']) {
    if (node[key]) {
      const found = findNodeById(node[key], targetId)
      if (found) return found
    }
  }
  return null
}

async function evaluateArtboard(inst, opts = {}) {
  const bundle = await loadBundle(inst.screenId)
  const session = bundle.createSession()
  const preset = DEVICE_PRESETS[view.device] || DEVICE_PRESETS.phone
  session.setConfig('viewport', JSON.stringify({ w: preset.w, h: preset.h, top: 59, bottom: 34 }))
  const cfg = { ...(inst.config || {}) }
  if (inst.screenId === 'help' && emergencyNumbersRaw && !cfg.numbers) {
    cfg.numbers = emergencyNumbersRaw
  }
  for (const [k, v] of Object.entries(cfg)) {
    session.setConfig(k, typeof v === 'string' ? v : JSON.stringify(v))
  }
  // MatchUIKit accessibilityLarge and Android fontScale 2.0 both map to accessibility2.
  const locale = inst.overrideLocale || view.locale
  session.setConfig('locale', JSON.stringify(locale))
  session.setConfig('env', JSON.stringify({
    w: preset.w, h: preset.h, sizeClass: preset.w < 600 ? 'compact' : 'regular',
    locale, rtl: localesMeta.some(l => l.code === locale && l.dir === 'rtl'),
    scheme: (inst.overrideTheme || view.theme) === 'light' ? 'light' : 'dark',
    dynamicType: view.big ? 'accessibility2' : 'large',
  }))
  session.update(JSON.stringify(inst.facts || {}))
  // Prime closure actions on initial render before replaying taps
  session.screenJson(inst.part || '')

  const commands = []
  for (const [i, [a, x]] of (inst.taps || []).entries()) {
    const handled = session.tap(a, x || '')
    if (!handled) commands.push({ _unhandled: true, action: a, arg: x })
    const drained = JSON.parse(session.commandsJson() || '[]')
    commands.push(...drained)
    if (opts.interactiveTap && i === (inst.taps || []).length - 1) performCanvasCommands(drained)
  }
  for (const ev of inst.events || []) {
    session.event(JSON.stringify(ev))
    commands.push(...JSON.parse(session.commandsJson() || '[]'))
  }
  const clockMs = Number(inst.clock || 0) + Number(inst.liveClock || 0)
  if (clockMs > 0) {
    session.advance(clockMs)
    commands.push(...JSON.parse(session.commandsJson() || '[]'))
  }

  let screen = JSON.parse(session.screenJson(inst.part || ''))
  if (typeof inst.scrollY === 'number' && inst.scrollY > 0) {
    const step = Math.max(1, Number(screen.ss || 16))
    const bucket = Math.floor(Math.max(0, inst.scrollY) / step)
    session.tap('__scrollY', String(bucket * step))
    screen = JSON.parse(session.screenJson(inst.part || ''))
  }
  if (inst.nodeId) {
    const extracted = findNodeById(screen, inst.nodeId)
    screen = extracted
      ? { v: 1, body: [extracted] }
      : { v: 1, body: [{ t: 'text', v: `Fragment node #${inst.nodeId} not present in this state`, s: 'sub', tone: 'dim' }] }
  }

  inst.session = session
  inst.lastScreen = screen
  inst.commands = commands
  return screen
}

// ── High-Fi Artboard Rendering ────────────────────────────────────────────
function statusBarHtml() {
  return `
    <div class="mc-statusbar">
      <span>9:41</span>
      <span class="mc-dynamic-island"></span>
      <span class="mc-status-right">
        <svg viewBox="0 0 18 12" fill="currentColor"><rect x="1" y="7" width="2.6" height="4" rx="1"/><rect x="5" y="5" width="2.6" height="6" rx="1"/><rect x="9" y="3" width="2.6" height="8" rx="1"/><rect x="13" y="1" width="2.6" height="10" rx="1"/></svg>
        <svg viewBox="0 0 24 12" fill="none"><rect x="0.8" y="1" width="19.5" height="10" rx="3" stroke="currentColor" stroke-width="1.3" opacity="0.5"/><rect x="2.6" y="2.8" width="14.5" height="6.4" rx="1.5" fill="currentColor"/><path d="M22 4.2v3.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity="0.5"/></svg>
      </span>
    </div>
  `
}

function canvasCommandLine(msg) {
  console.info('[match-command]', msg)
  let pill = document.querySelector('.mc-command-pill')
  if (!pill) {
    pill = document.createElement('div')
    pill.className = 'mc-command-pill'
    document.body.append(pill)
  }
  pill.textContent = msg
  pill.classList.add('show')
  clearTimeout(pill._timer)
  pill._timer = setTimeout(() => pill.classList.remove('show'), 1800)
}

function performCanvasCommands(commands) {
  for (const cmd of commands || []) {
    if (!cmd || typeof cmd !== 'object') continue
    if (cmd.c === 'clipboard.write' && cmd.text !== undefined) {
      navigator.clipboard?.writeText?.(String(cmd.text))
      canvasCommandLine('copied to clipboard')
    } else if (cmd.c === 'link.open' && cmd.url) {
      window.open(String(cmd.url), '_blank', 'noopener')
    } else if (cmd.c === 'haptic') {
      canvasCommandLine(`haptic · ${cmd.style || 'medium'}`)
    } else if (cmd.c === 'share') {
      canvasCommandLine(`share · ${cmd.url || cmd.text || ''}`)
    }
  }
}

function clearLiveTimer(inst) {
  if (inst.liveTimer) clearTimeout(inst.liveTimer)
  inst.liveTimer = null
}

function scheduleLiveTimer(inst) {
  clearLiveTimer(inst)
  if (view.tool !== 'interact' || window.__matchCanvasShotActive || !inst.session?.nextTimerMs) return
  const delay = inst.session.nextTimerMs()
  if (delay < 0) return
  inst.liveTimer = setTimeout(() => {
    inst.liveTimer = null
    if (view.tool !== 'interact' || window.__matchCanvasShotActive) return
    inst.liveClock = Number(inst.liveClock || 0) + Math.max(1, delay)
    renderArtboardContent(inst, { timer: true })
  }, Math.max(1, delay))
}

async function renderArtboardContent(inst, opts = {}) {
  if (!inst.mountBody) return
  const platform = inst.overridePlatform || (view.platform === 'both' ? 'ios' : view.platform)
  const theme = inst.overrideTheme || view.theme
  const locale = inst.overrideLocale || view.locale
  const preset = DEVICE_PRESETS[view.device] || DEVICE_PRESETS.phone
  const isFragment = inst.kind === 'fragment-node' || inst.kind === 'fragment-part'
  const width = isFragment ? Math.min(preset.w, 520) : preset.w
  const loc = localesMeta.find((l) => l.code === locale)
  const rtl = loc?.dir === 'rtl'

  inst.rootEl.setAttribute('data-theme', theme)
  inst.rootEl.setAttribute('data-platform', platform)
  inst.rootEl.setAttribute('dir', rtl ? 'rtl' : 'ltr')
  inst.rootEl.style.width = `${width}px`
  if (!isFragment) inst.rootEl.style.height = `${preset.h}px`
  if (inst.bezelEl) {
    inst.bezelEl.setAttribute('data-platform', platform)
    inst.bezelEl.setAttribute('data-device', preset.kind)
  }

  try {
    const screen = await evaluateArtboard(inst, opts)
    if (screen?.scheme) inst.rootEl.setAttribute('data-theme', screen.scheme)
    else inst.rootEl.removeAttribute('data-theme')
    inst.mountBody.style.padding = screen?.bleed ? '8px 0 24px' : ''
    inst.mountBody.style.overflowY = screen?.fit ? 'hidden' : ''
    inst.mountBody.classList.toggle('mc-viewport-fit', !!screen?.fit)
    inst.mountBody.classList.toggle('mc-viewport-bleed', !!screen?.bleed)
    // Full-bleed screen backdrop: paint `screen.bg` onto the entire phone screen
    // (under status bar, scroll viewport, floating footer, and home indicator) for 1:1 iOS parity.
    if (screen?.bg) {
      const raw = String(screen.bg).trim()
      const isRadial = raw.startsWith('radial:')
      const stops = (isRadial ? raw.slice(7) : raw).split(',').map((s) => s.trim()).filter(Boolean)
      inst.rootEl.style.background = stops.length > 1
        ? (isRadial ? `radial-gradient(ellipse 90% 55% at 50% 0%, ${stops.join(', ')})` : `linear-gradient(180deg, ${stops.join(', ')})`)
        : (stops[0] || '')
      const firstHex = (stops[0] || '').replace('#', '')
      if (firstHex.length >= 6) {
        const r = parseInt(firstHex.slice(0, 2), 16) / 255
        const g = parseInt(firstHex.slice(2, 4), 16) / 255
        const b = parseInt(firstHex.slice(4, 6), 16) / 255
        if (0.2126 * r + 0.7152 * g + 0.0722 * b < 0.35) {
          inst.rootEl.setAttribute('data-theme', 'dark')
        }
      }
    } else {
      inst.rootEl.style.background = ''
    }
    inst.mountBody.style.background = ''
    if (inst.mountFoot) inst.mountFoot.classList.toggle('mc-foot-float', !!screen?.footFloat)
    const prevScrollTop = inst.mountBody.scrollTop
    const isScrollRerender = !!opts?.preserveScroll
    const res = renderMatchScreen(screen, {
      catalog,
      locale,
      platform,
      big: view.big,
      cockpit: theme === 'cockpit',
      slotMode: view.parity ? 'parity' : 'rich',
      container: inst.mountBody,
      footContainer: inst.mountFoot,
      hidePeekDivider: true,
      onTap: (action, arg = '') => {
        if (view.tool !== 'interact') return
        inst.taps.push([action, arg])
        renderArtboardContent(inst, { interactiveTap: true, preserveScroll: true }).then(() => {
          if (view.selectedId === inst.id) syncInspector(inst)
        })
      },
    })
    if (isScrollRerender) {
      inst.mountBody.scrollTop = prevScrollTop
    } else if (typeof inst.scrollY === 'number' && inst.scrollY > 0) {
      inst.mountBody.scrollTop = inst.scrollY
    }
    if (screen?.sy && !inst.mountBody.dataset.scrollBound) {
      inst.mountBody.dataset.scrollBound = '1'
      let raf = 0
      let lastBucket = -1
      inst.mountBody.addEventListener('scroll', () => {
        if (raf) return
        raf = requestAnimationFrame(() => {
          raf = 0
          if (view.tool !== 'interact') return
          const step = Math.max(1, Number(inst.renderedScreen?.ss || 16))
          const y = Math.max(0, inst.mountBody.scrollTop)
          const bucket = Math.floor(y / step)
          if (bucket === lastBucket) return
          lastBucket = bucket
          const val = String(bucket * step)
          const last = inst.taps.at(-1)
          if (last?.[0] === '__scrollY') {
            if (last[1] === val) return
            last[1] = val
          } else {
            inst.taps.push(['__scrollY', val])
          }
          renderArtboardContent(inst, { preserveScroll: true })
        })
      }, { passive: true })
    }
    if (inst.nativeHost && !opts.timer && (!opts.preserveScroll || opts.interactiveTap)) loadNativeParity(inst, screen)
    inst.renderedScreen = screen
    inst.rendered = true
    inst.runMeasures = res.runMeasures
    inst.warningsPromise = res.warningsPromise
    res.warningsPromise?.then((warnings) => {
      inst.layoutWarnings = warnings
      if (inst.warnEl) {
        inst.warnEl.textContent = warnings.length ? `⚠ ${warnings.length}` : ''
        inst.warnEl.title = warnings.map((w) => w.msg).join('\n')
        inst.warnEl.style.display = warnings.length ? '' : 'none'
      }
    })
    scheduleLiveTimer(inst)
    if (view.selectedId === inst.id) syncInspector(inst)
  } catch (e) {
    inst.mountBody.innerHTML = `<div class="mc-artboard-err">${String(e.message || e)}</div>`
  }
}

let rebuildSeq = 0

async function createArtboardElement(spec) {
  const isFragment = spec.kind === 'fragment-node' || spec.kind === 'fragment-part'
  const fx = await loadFixture(spec.screenId)
  const allCases = fx.cases || []
  const matchingCases = spec.part && spec.kind === 'fragment-part'
    ? allCases.filter((c) => c.part === spec.part)
    : allCases

  const initialCaseObj = spec.facts
    ? { name: 'fragment', facts: spec.facts, taps: spec.taps || [], config: spec.config || {}, part: spec.part || '' }
    : (matchingCases.find((c) => c.name === spec.caseName) || matchingCases[0] || { name: 'default', facts: {}, taps: [] })

  const inst = {
    id: spec.id,
    kind: spec.kind,
    title: spec.title,
    screenId: spec.screenId,
    fragmentId: isFragment ? spec.id : '',
    nodeId: spec.nodeId || '',
    part: spec.part !== undefined ? spec.part : (initialCaseObj.part || ''),
    caseName: initialCaseObj.name || '',
    sha256: spec.sha256 || '',
    facts: JSON.parse(JSON.stringify(initialCaseObj.facts || {})),
    taps: JSON.parse(JSON.stringify(initialCaseObj.taps || [])),
    config: JSON.parse(JSON.stringify(initialCaseObj.config || {})),
    clock: Number(initialCaseObj.clock || 0),
    events: JSON.parse(JSON.stringify(initialCaseObj.events || [])),
    scrollY: Number(initialCaseObj.scrollY || 0),
    liveClock: 0,
    liveTimer: null,
    layoutWarnings: [],
    overrideTheme: spec.overrideTheme || null,
    overridePlatform: spec.overridePlatform || null,
    overrideLocale: spec.overrideLocale || null,
    allCases: matchingCases,
    rendered: false,
    commands: [],
    lastScreen: null,
  }

  const wrap = document.createElement('div')
  wrap.className = `mc-artboard${view.selectedId === inst.id ? ' selected' : ''}`
  wrap.dataset.artboardId = inst.id

  // Header chrome
  const head = document.createElement('div')
  head.className = 'mc-ab-head'
  const meta = document.createElement('div')
  meta.className = 'mc-ab-meta'
  const dot = document.createElement('span')
  dot.className = 'mc-ab-dot'
  const title = document.createElement('span')
  title.className = 'mc-ab-title'
  title.textContent = spec.variantLabel ? `${spec.title} · ${spec.variantLabel}` : spec.title
  const warnEl = document.createElement('span')
  warnEl.className = 'mc-warn-badge'
  warnEl.style.display = 'none'
  meta.append(dot, title, warnEl)
  inst.warnEl = warnEl

  if (spec.platformBadge) {
    const p = document.createElement('span')
    p.className = `mc-ab-plat${spec.platformBadge === 'Android' ? ' android' : ''}`
    p.textContent = spec.platformBadge
    meta.append(p)
  }
  if (spec.kind === 'fragment-node') {
    const k = document.createElement('span')
    k.className = 'mc-ab-kind'
    k.textContent = 'FRAGMENT'
    meta.append(k)
  } else if (spec.kind === 'fragment-part') {
    const k = document.createElement('span')
    k.className = 'mc-ab-kind part'
    k.textContent = 'PART'
    meta.append(k)
  }

  const ctrls = document.createElement('div')
  ctrls.className = 'mc-ab-controls'
  if (!spec.facts && matchingCases.length > 1 && !spec.isSubVariant && !fansOut(spec)) {
    const sel = document.createElement('select')
    sel.className = 'mc-ab-case'
    sel.title = 'Switch fixture case'
    for (const c of matchingCases) {
      sel.append(new Option(c.name, c.name))
    }
    sel.value = inst.caseName
    sel.onchange = () => {
      const picked = matchingCases.find((c) => c.name === sel.value)
      if (!picked) return
      const targets = [inst, artboardInstances.get(`${inst.id}::android`)].filter(Boolean)
      for (const t of targets) {
        t.caseName = picked.name
        t.part = picked.part || ''
        t.facts = JSON.parse(JSON.stringify(picked.facts || {}))
        t.taps = JSON.parse(JSON.stringify(picked.taps || []))
        t.config = JSON.parse(JSON.stringify(picked.config || {}))
        t.clock = Number(picked.clock || 0)
        t.events = JSON.parse(JSON.stringify(picked.events || []))
        t.scrollY = Number(picked.scrollY || 0)
        t.liveClock = 0
        renderArtboardContent(t)
      }
    }
    ctrls.append(sel)
  }

  if (!spec.isSubVariant && matchingCases.length > 1 && !spec.facts) {
    const expBtn = document.createElement('button')
    expBtn.type = 'button'
    const fanned = fansOut(spec)
    expBtn.className = `mc-ab-btn${fanned ? ' active' : ''}`
    expBtn.textContent = `⊞ ${matchingCases.length}`
    expBtn.title = fanned ? 'Collapse to one case with a picker' : 'Lay out all fixture cases side-by-side'
    expBtn.onclick = (e) => {
      e.stopPropagation()
      if (fanned) view.collapsed.add(inst.id)
      else view.collapsed.delete(inst.id)
      view.compareId = null
      view.nativeId = null
      rebuildStage()
    }
    ctrls.append(expBtn)
  }

  if (!spec.isSubVariant) {
    const cmpBtn = document.createElement('button')
    cmpBtn.type = 'button'
    cmpBtn.className = `mc-ab-btn${view.compareId === inst.id ? ' active' : ''}`
    cmpBtn.textContent = '◫'
    cmpBtn.title = 'Compare Light / Dark / Cockpit & Android side-by-side'
    cmpBtn.onclick = (e) => {
      e.stopPropagation()
      view.compareId = view.compareId === inst.id ? null : inst.id
      view.nativeId = null
      rebuildStage()
    }
    ctrls.append(cmpBtn)

    const natBtn = document.createElement('button')
    natBtn.type = 'button'
    natBtn.className = `mc-ab-btn${view.nativeId === inst.id ? ' active' : ''}`
    natBtn.textContent = 'Native'
    natBtn.title = 'Render selected platforms with MatchUIKit and Android Views'
    natBtn.onclick = (e) => {
      e.stopPropagation()
      view.nativeId = view.nativeId === inst.id ? null : inst.id
      view.compareId = null
      rebuildStage()
    }
    ctrls.append(natBtn)
  }

  head.append(meta, ctrls)

  // Artboard Frame (High-Fi Phone Bezel vs Intrinsic Fragment Card)
  const canvasBox = document.createElement('div')
  canvasBox.className = 'mc-artboard-canvas'

  const matchRoot = document.createElement('div')
  matchRoot.className = isFragment ? 'mc-fragment-frame match-root' : 'mc-phone-screen match-root'
  if (isFragment) matchRoot.dataset.backdrop = spec.backdrop || 'page'

  const bodyEl = document.createElement('div')
  bodyEl.className = isFragment ? 'mc-fragment-body' : 'mc-screen-viewport'
  bodyEl.innerHTML = '<div class="mc-artboard-placeholder">rendering…</div>'

  const footEl = document.createElement('div')
  footEl.className = isFragment ? 'mc-fragment-foot' : 'mc-screen-foot'

  if (isFragment) {
    if (spec.glassChrome) matchRoot.dataset.glassChrome = spec.glassChrome
    if (spec.backdrop === 'sheet') {
      const handle = document.createElement('div')
      handle.className = 'mc-fragment-handle'
      matchRoot.append(handle)
    }
    if (spec.glassChrome === 'capsule') {
      bodyEl.classList.add('m-glass', 'mc-glass-capsule')
    } else if (spec.glassChrome === 'card') {
      bodyEl.classList.add('m-glass', 'mc-glass-card')
    }
    matchRoot.append(bodyEl, footEl)
    canvasBox.append(matchRoot)
  } else {
    const bezel = document.createElement('div')
    bezel.className = 'mc-phone-bezel'
    bezel.dataset.platform = spec.overridePlatform || (view.platform === 'both' ? 'ios' : view.platform)
    matchRoot.innerHTML = statusBarHtml()
    const home = document.createElement('div')
    home.className = 'mc-home-indicator'
    matchRoot.append(bodyEl, footEl, home)
    bezel.append(matchRoot)
    canvasBox.append(bezel)
    inst.bezelEl = bezel
  }

  // Comment overlay (SVG + Pins)
  const overlay = document.createElement('div')
  overlay.className = 'mc-comment-overlay'
  overlay.innerHTML = '<svg class="mc-comment-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none"></svg><div class="mc-comment-pins"></div>'
  canvasBox.append(overlay)

  wrap.append(head, canvasBox)
  wrap.addEventListener('pointerdown', () => selectArtboard(inst.id))

  inst.el = wrap
  inst.rootEl = matchRoot
  inst.mountBody = bodyEl
  inst.mountFoot = footEl

  artboardInstances.set(inst.id, inst)
  commentsCtrl.registerOverlay(inst.id, overlay, canvasBox)

  return wrap
}

async function rebuildStage({ reframe = false } = {}) {
  const mySeq = ++rebuildSeq
  const q = view.search.trim().toLowerCase()
  const items = [
    ...workspace.screens.map((s) => ({
      ...s,
      screenId: s.id,
      caseName: s.defaultCase,
    })),
    ...workspace.fragments,
  ]
  const neededScreens = [...new Set(items.map((it) => it.screenId))]
  await Promise.all(neededScreens.map((id) => loadFixture(id).catch(() => ({ cases: [] }))))
  if (mySeq !== rebuildSeq) return

  for (const id of artboardInstances.keys()) commentsCtrl.unregisterOverlay(id)
  artboardInstances.clear()
  stageEl.replaceChildren()

  for (const group of workspace.groups) {
    if (view.section !== 'all' && group.section !== view.section) continue
    const groupItems = items.filter((it) => {
      if (it.group !== group.id) return false
      if (!q) return true
      return (
        it.id.toLowerCase().includes(q) ||
        it.title.toLowerCase().includes(q) ||
        (it.subtitle || '').toLowerCase().includes(q) ||
        (it.screenId || '').toLowerCase().includes(q)
      )
    })
    if (!groupItems.length) continue

    const sec = document.createElement('section')
    sec.className = 'mc-section'
    const sh = document.createElement('div')
    sh.className = 'mc-section-head'
    const st = document.createElement('div')
    st.className = 'mc-section-title'
    st.textContent = group.title
    const sp = document.createElement('span')
    sp.className = 'mc-section-pill'
    sp.textContent = `${groupItems.length} ${group.section === 'fragments' ? 'fragments' : 'screens'}`
    sh.append(st, sp)

    const track = document.createElement('div')
    track.className = 'mc-row-track'

    for (const item of groupItems) {
      const isDuo = view.platform === 'both' && !fansOut(item) && view.compareId !== item.id && view.nativeId !== item.id
      const el = await createArtboardElement(
        isDuo
          ? { ...item, overridePlatform: 'ios', platformBadge: 'iOS' }
          : fansOut(item) ? { ...item, variantLabel: item.cases[0].name } : item,
      )
      if (view.nativeId === item.id) {
        const strip = document.createElement('div')
        strip.className = 'mc-expanded-strip'
        strip.append(el)
        const nativeHost = document.createElement('div')
        nativeHost.className = 'mc-native-card'
        nativeHost.innerHTML = '<div class="mc-native-status">Rendering native preview…</div>'
        strip.append(nativeHost)
        track.append(strip)
        const inst = artboardInstances.get(item.id)
        inst.nativeHost = nativeHost
        inst.rendered = 'loading'
        renderArtboardContent(inst)
      } else if (isDuo) {
        const pair = document.createElement('div')
        pair.className = 'mc-duo-pair'
        const androidEl = await createArtboardElement({
          ...item,
          id: `${item.id}::android`,
          overridePlatform: 'android',
          platformBadge: 'Android',
          isSubVariant: true,
        })
        pair.append(el, androidEl)
        track.append(pair)
      } else if (fansOut(item)) {
        const strip = document.createElement('div')
        strip.className = 'mc-expanded-strip'
        strip.append(el)
        const inst = artboardInstances.get(item.id)
        for (const c of (inst?.allCases || []).slice(1)) {
          const sub = await createArtboardElement({
            ...item,
            id: `${item.id}::case::${c.name}`,
            caseName: c.name,
            part: c.part || item.part || '',
            variantLabel: c.name,
            isSubVariant: true,
          })
          strip.append(sub)
        }
        track.append(strip)
      } else if (view.compareId === item.id) {
        const strip = document.createElement('div')
        strip.className = 'mc-expanded-strip'
        strip.append(el)
        const matrix = [
          { label: 'Dark · iOS', overrideTheme: 'dark', overridePlatform: 'ios' },
          { label: 'Cockpit · iOS', overrideTheme: 'cockpit', overridePlatform: 'ios' },
          { label: 'Light · Android', overrideTheme: 'light', overridePlatform: 'android' },
        ]
        for (const m of matrix) {
          const sub = await createArtboardElement({
            ...item,
            id: `${item.id}::cmp::${m.label}`,
            variantLabel: m.label,
            overrideTheme: m.overrideTheme,
            overridePlatform: m.overridePlatform,
            isSubVariant: true,
          })
          strip.append(sub)
        }
        track.append(strip)
      } else {
        track.append(el)
      }
    }

    sec.append(sh, track)
    stageEl.append(sec)
  }
  if (mySeq !== rebuildSeq) return
  if (reframe) {
    view.x = 40
    view.y = 24
    applyTransform()
  } else {
    scheduleVisibilityCheck()
  }
}

async function loadNativeParity(inst, screen) {
  const hostEl = inst.nativeHost
  const request = Symbol()
  inst.nativeRequest = request
  hostEl.textContent = 'Rendering native preview…'
  try {
    const screenBgDark = screen?.bg && /^((radial:)?#0|#1)/i.test(screen.bg)
    const opts = {
      locale: view.locale,
      dark: screenBgDark || view.theme !== 'light',
      cockpit: view.theme === 'cockpit',
      big: view.big,
      width: view.width,
    }
    const res = await fetch('/api/native-render', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        lanes: view.platform === 'both' ? ['ios', 'android'] : [view.platform],
        items: [{ name: `${inst.screenId}-${inst.caseName || 'live'}`, screen }],
        opts,
      }),
    })
    const data = await res.json()
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`)

    if (inst.nativeRequest !== request) return
    hostEl.replaceChildren()
    for (const [lane, out] of Object.entries(data)) {
      const col = document.createElement('div')
      col.className = 'mc-native-lane'
      const head = document.createElement('div')
      head.className = 'mc-ab-head'
      head.innerHTML = `<div class="mc-ab-meta"><span class="mc-ab-title">${lane === 'ios' ? 'MatchUIKit · Catalyst' : 'Android Views · layoutlib'}</span><span class="mc-ab-plat${lane === 'android' ? ' android' : ''}">${out.ms ?? '?'} ms${out.built ? ' (rebuilt)' : ''}</span></div>`
      col.append(head)
      if (out.error) {
        const err = document.createElement('div')
        err.className = 'mc-native-status'
        err.textContent = out.error
        col.append(err)
      } else {
        for (const warning of Object.values(out.issues || {}).flat()) {
          const issue = document.createElement('div')
          issue.className = 'mc-native-status'
          issue.textContent = warning
          col.append(issue)
        }
        for (const f of out.files || []) {
          const img = new Image()
          img.className = 'mc-native-img'
          img.style.width = `${view.width}px`
          img.src = `${f}?t=${Date.now()}`
          col.append(img)
        }
      }
      hostEl.append(col)
    }
  } catch (e) {
    if (inst.nativeRequest === request) hostEl.textContent = 'Native render unavailable\n' + String(e.message || e)
  }
}

function rerenderVisibleArtboards() {
  for (const inst of artboardInstances.values()) {
    if (inst.rendered === true) renderArtboardContent(inst)
  }
}

// ── Selection & Inspector ─────────────────────────────────────────────────
function selectArtboard(id) {
  if (view.selectedId && artboardInstances.get(view.selectedId)?.el) {
    artboardInstances.get(view.selectedId).el.classList.remove('selected')
  }
  view.selectedId = id
  const inst = artboardInstances.get(id)
  if (inst?.el) inst.el.classList.add('selected')
  if (inst) syncInspector(inst)
}

function tapsOf(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) { node.forEach((n) => tapsOf(n, acc)); return acc }
  if (node.a && node.t !== 'choice' && node.t !== 'tabs') acc.push([node.a, node.x || ''])
  if (node.t === 'menu') for (const i of node.items || []) if (i.a) acc.push([i.a, i.x || ''])
  if (node.t === 'choice' || node.t === 'tabs') for (const i of node.items || []) acc.push([node.a, i.x || ''])
  for (const k of ['lead', 'peek', 'body', 'foot', 'c', 'btns']) if (node[k]) tapsOf(node[k], acc)
  return acc
}

function syncInspector(inst) {
  $('insp-title').textContent = `${inst.title}${inst.caseName ? ` · ${inst.caseName}` : ''}`
  $('insp-facts').value = JSON.stringify(inst.facts || {}, null, 2)
  $('insp-tree').textContent = JSON.stringify(inst.lastScreen || {}, null, 2)
  $('insp-cmd-count').textContent = String(inst.commands.length)

  const tapsEl = $('insp-taps')
  tapsEl.replaceChildren()
  const seen = new Set()
  for (const [a, x] of tapsOf(inst.lastScreen)) {
    const key = `${a}|${x}`
    if (seen.has(key)) continue
    seen.add(key)
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'mc-tap-chip'
    b.textContent = x ? `${a} · ${x}` : a
    b.onclick = () => {
      inst.taps.push([a, x])
      renderArtboardContent(inst)
    }
    tapsEl.append(b)
  }

  $('insp-tap-log').textContent = inst.taps.length
    ? inst.taps.map(([a, x], i) => `${i + 1}. ${a}${x ? `(${x})` : ''}`).join('\n')
    : 'No taps yet — switch to Interact (V) and click inside the artboard.'

  const cmdsEl = $('insp-cmds')
  cmdsEl.replaceChildren()
  if (!inst.commands.length) {
    cmdsEl.innerHTML = '<div class="mc-muted">No commands emitted yet.</div>'
  } else {
    for (const c of [...inst.commands].reverse()) {
      const div = document.createElement('div')
      div.className = 'mc-cmd-item'
      div.textContent = JSON.stringify(c, null, 2)
      cmdsEl.append(div)
    }
  }
}

// ── Tool & Status Wiring ──────────────────────────────────────────────────
function setTool(tool) {
  view.tool = tool
  if (tool !== 'interact') for (const inst of artboardInstances.values()) clearLiveTimer(inst)
  viewportEl.dataset.tool = tool
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool))
}

function setStatus(msg, state = 'ok') {
  $('status-text').textContent = msg
  const dot = $('live-dot')
  dot.classList.toggle('building', state === 'building')
  dot.classList.toggle('error', state === 'error')
}

const commentsCtrl = createCommentsController({
  getTool: () => view.tool,
  getViewContext: (artboardId) => {
    const inst = artboardId ? artboardInstances.get(artboardId) : null
    const platform = inst?.overridePlatform || (view.platform === 'both' ? 'ios' : view.platform)
    return {
      platform,
      theme: inst?.overrideTheme || view.theme,
      locale: inst?.overrideLocale || view.locale,
      width: view.width,
      big: view.big,
    }
  },
  getArtboardMeta: (id) => artboardInstances.get(id),
  onFocusComment: async (c) => {
    if (c.view?.theme && c.view.theme !== view.theme) {
      view.theme = c.view.theme
      $('ctrl-theme').value = view.theme
      rerenderVisibleArtboards()
    }
    if (c.artboardId?.endsWith('::android') && view.platform !== 'both') {
      view.platform = 'both'
      $('ctrl-platform').value = 'both'
      await rebuildStage()
    } else if (c.view?.platform && view.platform !== 'both' && c.view.platform !== view.platform) {
      view.platform = c.view.platform
      $('ctrl-platform').value = view.platform
      rerenderVisibleArtboards()
    }
    focusArtboard(c.artboardId)
  },
  onStatus: setStatus,
})

// ── Live Reload SSE ───────────────────────────────────────────────────────
function connectEvents() {
  const es = new EventSource('/api/events')
  es.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.type === 'building') {
      setStatus(`rebuilding ${msg.file}…`, 'building')
    } else if (msg.type === 'bundles_rebuilt') {
      if (!msg.ok) return setStatus(`JSX build failed: ${msg.error}`, 'error')
      bundleCache.clear()
      rerenderVisibleArtboards()
      setStatus(`rebuilt in ${msg.ms} ms`, 'ok')
    } else if (msg.type === 'fixture') {
      fixtureCache.delete(msg.screenId)
      for (const inst of artboardInstances.values()) {
        if (inst.screenId === msg.screenId && inst.rendered === true) {
          const fx = await loadFixture(msg.screenId)
          const updated = (fx.cases || []).find((c) => c.name === inst.caseName)
          if (updated && !inst.nodeId) {
            inst.facts = JSON.parse(JSON.stringify(updated.facts || {}))
            inst.taps = JSON.parse(JSON.stringify(updated.taps || []))
            inst.config = JSON.parse(JSON.stringify(updated.config || {}))
            inst.clock = Number(updated.clock || 0)
            inst.events = JSON.parse(JSON.stringify(updated.events || []))
            inst.scrollY = Number(updated.scrollY || 0)
            inst.liveClock = 0
          }
          renderArtboardContent(inst)
        }
      }
      setStatus(`fixture updated: ${msg.screenId}`)
    } else if (msg.type === 'catalog') {
      const cat = await fetch('/api/catalog?t=' + Date.now()).then((r) => r.json())
      catalog = cat.strings || {}
      rerenderVisibleArtboards()
      setStatus('i18n catalog reloaded')
    } else if (msg.type === 'comment') {
      commentsCtrl.refresh()
    } else if (msg.type === 'ui') {
      location.reload()
    }
  }
  es.onerror = () => setStatus('reconnecting…', 'building')
}

// Screenshot automation hook used by project-local shot scripts. It drives the
// same canvas artboards and renderer as interactive use, but avoids depending
// on pointer coordinates in the transformed infinite canvas.
window.__matchCanvasShot = {
  async prepare(screenId, caseName, opts = {}) {
    if (!workspace) throw new Error('Canvas workspace is not loaded')
    const wasFanned = !view.collapsed.has(screenId)
    view.collapsed.add(screenId)
    view.compareId = null
    view.nativeId = null
    if (view.search !== screenId || wasFanned) {
      view.search = screenId
      $('search').value = screenId
      await rebuildStage({ reframe: true })
    }
    const inst = artboardInstances.get(screenId)
    if (!inst) throw new Error(`No artboard for ${screenId}`)
    if (caseName) {
      const picked = (inst.allCases || []).find((c) => c.name === caseName)
      if (!picked) throw new Error(`No case ${caseName} for ${screenId}`)
      inst.caseName = picked.name
      inst.part = picked.part || ''
      inst.facts = JSON.parse(JSON.stringify(picked.facts || {}))
      inst.taps = JSON.parse(JSON.stringify(picked.taps || []))
      inst.config = JSON.parse(JSON.stringify(picked.config || {}))
      inst.clock = Number(picked.clock || 0)
      inst.events = JSON.parse(JSON.stringify(picked.events || []))
      inst.scrollY = Number(picked.scrollY || 0)
    }
    inst.liveClock = 0
    window.__matchCanvasShotActive = true
    view.x = 0
    view.y = 0
    view.scale = 1
    applyTransform()
    try {
      await renderArtboardContent(inst)
    } finally {
      window.__matchCanvasShotActive = false
    }
    if (opts.full) {
      const viewportEl = inst.el.querySelector('.mc-screen-viewport')
      if (viewportEl) {
        const current = parseFloat(getComputedStyle(inst.rootEl).height) || inst.rootEl.clientHeight
        const extra = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight)
        inst.rootEl.style.height = `${Math.ceil(current + extra)}px`
        viewportEl.style.overflowY = 'hidden'
      }
    }
    const titleEl = inst.el.querySelector('.mc-ab-title')
    if (titleEl && caseName) titleEl.textContent = `${inst.title} · ${caseName}`
    if (inst.warningsPromise) await inst.warningsPromise
    const r = inst.el.getBoundingClientRect()
    const warnings = inst.layoutWarnings || []
    return { x: r.left, y: r.top, width: r.width, height: r.height, warnings }
  },
}

// ── Boot ──────────────────────────────────────────────────────────────────
async function init() {
  setStatus('loading workspace…', 'building')
  const [ws, cat, locs, em] = await Promise.all([
    fetch('/api/workspace').then((r) => r.json()),
    fetch('/api/catalog').then((r) => r.json()),
    fetch('/api/locales').then((r) => r.json()),
    fetch('/api/emergency-numbers').then((r) => (r.ok ? r.text() : null)).catch(() => null),
  ])

  workspace = ws
  catalog = cat.strings || {}
  localesMeta = Array.isArray(locs) ? locs : []
  emergencyNumbersRaw = em

  try {
    const fonts = await fetch('/api/fonts').then((r) => r.json())
    const css = (fonts.files || []).map((file) => {
      const family = file.replace(/\.(ttf|otf)$/i, '')
      return `@font-face{font-family:"${family}";src:url("/api/fonts/${encodeURIComponent(file)}");font-display:swap}`
    }).join('\n')
    if (css) document.head.append(Object.assign(document.createElement('style'), { textContent: css }))
  } catch { /* custom fonts are optional */ }

  $('status-project').textContent = ws.project.name
  setStatus(`${ws.project.screenCount} screens · ${ws.project.fragmentCount} fragments · ${ws.project.totalCases} cases`)

  for (const l of localesMeta) {
    $('ctrl-locale').append(new Option(l.code, l.code))
  }
  if (!localesMeta.length) $('ctrl-locale').append(new Option('en', 'en'))

  const params = new URLSearchParams(location.search)
  if (params.has('screen')) view.search = $('search').value = params.get('screen')
  if (params.get('big') === '1') view.big = $('ctrl-big').checked = true
  // Wire toolbar controls
  for (const btn of document.querySelectorAll('[data-tool]')) {
    btn.onclick = () => setTool(btn.dataset.tool)
  }
  for (const btn of document.querySelectorAll('[data-section]')) {
    btn.onclick = () => {
      view.section = btn.dataset.section
      document.querySelectorAll('[data-section]').forEach((b) => b.classList.toggle('active', b === btn))
      rebuildStage({ reframe: true })
    }
  }
  $('search').oninput = () => {
    view.search = $('search').value
    rebuildStage({ reframe: true })
  }

  $('ctrl-platform').onchange = () => {
    const prev = view.platform
    view.platform = $('ctrl-platform').value
    if (prev === 'both' || view.platform === 'both') rebuildStage()
    else rerenderVisibleArtboards()
  }
  $('ctrl-theme').onchange = () => { view.theme = $('ctrl-theme').value; rerenderVisibleArtboards() }
  $('ctrl-locale').onchange = () => { view.locale = $('ctrl-locale').value; rerenderVisibleArtboards() }
  $('ctrl-width').onchange = () => {
    const key = $('ctrl-width').value
    const preset = DEVICE_PRESETS[key] || DEVICE_PRESETS.phone
    view.device = key
    view.width = preset.w
    view.height = preset.h
    rerenderVisibleArtboards()
  }
  $('ctrl-big').onchange = () => { view.big = $('ctrl-big').checked; rerenderVisibleArtboards() }
  $('ctrl-parity').onchange = () => { view.parity = $('ctrl-parity').checked; rerenderVisibleArtboards() }

  $('btn-surface').onclick = () => {
    document.body.dataset.surface = document.body.dataset.surface === 'dark' ? 'cream' : 'dark'
  }
  $('btn-comments').onclick = () => {
    const drawer = $('comments-drawer')
    drawer.hidden = !drawer.hidden
    $('btn-comments').classList.toggle('active', !drawer.hidden)
    if (!drawer.hidden) {
      $('inspector-drawer').hidden = true
      $('btn-inspector').classList.remove('active')
    }
  }
  $('btn-inspector').onclick = () => {
    const drawer = $('inspector-drawer')
    drawer.hidden = !drawer.hidden
    $('btn-inspector').classList.toggle('active', !drawer.hidden)
    if (!drawer.hidden) {
      $('comments-drawer').hidden = true
      $('btn-comments').classList.remove('active')
    }
  }
  $('insp-close').onclick = () => {
    $('inspector-drawer').hidden = true
    $('btn-inspector').classList.remove('active')
  }

  for (const btn of document.querySelectorAll('[data-itab]')) {
    btn.onclick = () => {
      document.querySelectorAll('[data-itab]').forEach((b) => b.classList.toggle('active', b === btn))
      document.querySelectorAll('[data-ipane]').forEach((p) => p.classList.toggle('active', p.dataset.ipane === btn.dataset.itab))
    }
  }

  $('insp-apply').onclick = () => {
    const inst = artboardInstances.get(view.selectedId)
    if (!inst) return
    try {
      inst.facts = JSON.parse($('insp-facts').value)
      renderArtboardContent(inst)
      setStatus(`Applied facts to ${inst.title}`)
    } catch (e) {
      setStatus(`Invalid JSON: ${e.message}`, 'error')
    }
  }
  $('insp-reset').onclick = async () => {
    const inst = artboardInstances.get(view.selectedId)
    if (!inst) return
    const fx = await loadFixture(inst.screenId)
    const orig = (fx.cases || []).find((c) => c.name === inst.caseName)
    if (orig) {
      inst.facts = JSON.parse(JSON.stringify(orig.facts || {}))
      inst.taps = JSON.parse(JSON.stringify(orig.taps || []))
      renderArtboardContent(inst)
    }
  }
  $('insp-save').onclick = async () => {
    const inst = artboardInstances.get(view.selectedId)
    if (!inst || inst.nodeId) return
    const fx = await loadFixture(inst.screenId)
    const name = prompt('Save as fixture case name:', inst.caseName || 'custom')
    if (!name) return
    const nextCase = { name, ...(inst.part ? { part: inst.part } : {}), facts: inst.facts, ...(inst.taps.length ? { taps: inst.taps } : {}) }
    const idx = (fx.cases || []).findIndex((c) => c.name === name)
    if (idx >= 0) fx.cases[idx] = nextCase
    else fx.cases.push(nextCase)
    await fetch(`/api/fixture/${inst.screenId}`, { method: 'PUT', body: JSON.stringify(fx, null, 2) + '\n' })
    setStatus(`Saved "${name}" to ${inst.screenId}.json`)
  }
  $('insp-copy-tree').onclick = () => {
    navigator.clipboard?.writeText($('insp-tree').textContent)
    setStatus('Copied Wire Screen JSON')
  }

  $('btn-rebuild').onclick = async () => {
    setStatus('rebuilding JSX bundles…', 'building')
    const r = await fetch('/api/rebuild', { method: 'POST' }).then((x) => x.json())
    if (!r.ok) return setStatus(`Build error: ${r.error}`, 'error')
    bundleCache.clear()
    rerenderVisibleArtboards()
    setStatus(`rebuilt in ${r.ms} ms`)
  }

  $('zoom-in').onclick = () => zoomAt(1.22, window.innerWidth / 2, window.innerHeight / 2)
  $('zoom-out').onclick = () => zoomAt(1 / 1.22, window.innerWidth / 2, window.innerHeight / 2)
  $('zoom-reset').onclick = () => { view.scale = 1; applyTransform() }
  $('zoom-fit').onclick = fitAll
  $('zoom-focus').onclick = () => view.selectedId && focusArtboard(view.selectedId)

  await rebuildStage()
  await commentsCtrl.refresh()
  applyTransform()
  connectEvents()
}

init().catch((e) => setStatus(`Init failed: ${e.message}`, 'error'))
