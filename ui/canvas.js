import { canvasGlass, glassZoom, screenBackground } from './glass.js'
import { listStates } from './state-cases.js'
import { renderState, settleStates, setupPaletteEditor } from './states.js'
import { replay, findNodeById } from './replay.js'
import { renderMatchScreen } from '/match/renderer.js'
import { createCommentsController } from './comments-ui.js'
import { renderMatrix, resolveMatrixVariants, matrixStats } from './matrix.js'

// The project's own icon table, read by the renderer's icons.js before the generic one.
globalThis.__MATCH_ICON_GLYPHS__ = await fetch('/api/icon-glyphs').then((r) => r.json()).catch(() => ({}))

const $ = (id) => document.getElementById(id)

// ── Global State ──────────────────────────────────────────────────────────
let workspace = null
let catalog = {}
let localesMeta = []
let emergencyNumbersRaw = null
let matrixVariants = [] // the long-text matrix every case is also drawn in (matrix.js)
let catalogRev = 0      // bumped when the catalog reloads, so cached matrix renders of old strings miss
let bundleGen = 0       // bumped when bundles are rebuilt, so each case's screen is evaluated again
let checkingAll = false // the headless check drives the matrix itself

const bundleCache = new Map()
const fixtureCache = new Map()
const artboardInstances = new Map() // artboardId -> runtime state

const DEVICE_PRESETS = {
  'watch-sm': { w: 176, h: 215, kind: 'watch', label: 'Watch 41mm' },
  watch: { w: 205, h: 251, kind: 'watch', label: 'Watch Ultra' },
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
  // Read all geometry before mounting. Alternating reads and writes forces
  // a layout of the entire stage for each phone that enters the viewport.
  const visible = []
  const pad = 110
  const vw = window.innerWidth
  const vh = window.innerHeight
  for (const inst of artboardInstances.values()) {
    if (inst.rendered || !inst.el || !!inst.state !== stateMode()) continue
    const r = inst.el.getBoundingClientRect()
    if (r.right >= -pad && r.left <= vw + pad && r.bottom >= -pad && r.top <= vh + pad) {
      if (visible.length >= (stateMode() ? 3 : 2)) {
        scheduleVisibilityCheck()
        break
      }
      inst.rendered = 'loading'
      visible.push(inst)
    }
  }
  if (!visible.length) {
    if (stateMode() && !stateFocus) warmNearbyStates()
    return
  }
  if (stateMode()) {
    const seq = rebuildSeq
    if (!visRaf && !stateFocus) warmNearbyStates()
    renderStateBatch(visible, seq, performance.now()).catch(error => {
      if (seq === rebuildSeq) setStatus(error.message, 'error')
    })
  } else {
    for (const inst of visible) renderArtboardContent(inst)
  }
}

// Warm the next screenful a phone at a time. Recheck geometry after a
// pan, and drop the work when a query or settings change replaces the grid.
let warmTimer
function warmNearbyStates() {
  if (warmTimer || searchTimer || document.hidden) return
  const seq = rebuildSeq
  warmTimer = setTimeout(async () => {
    warmTimer = null
    if (seq !== rebuildSeq || searchTimer || document.hidden || visRaf || transformFrame) return
    for (const inst of artboardInstances.values()) {
      if (!inst.cacheable || inst.rendered) continue
      const r = inst.el.getBoundingClientRect()
      if (r.top > innerHeight * 2 || r.bottom < -innerHeight || r.left > innerWidth || r.right < 0) continue
      inst.rendered = 'loading'
      try {
        await renderStateBatch([inst], seq, performance.now(), true)
      } catch (error) {
        if (seq === rebuildSeq) setStatus(error.message, 'error')
      }
      if (seq === rebuildSeq) warmNearbyStates()
      break
    }
  }, 35)
}

let transformFrame = 0
function requestTransform() {
  if (!transformFrame) transformFrame = requestAnimationFrame(() => {
    transformFrame = 0
    applyTransform()
  })
}

function applyTransform() {
  glassZoom(stageEl, view.scale)
  stageEl.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`
  const spacing = Math.max(12, Math.min(44, 22 * view.scale))
  gridBgEl.style.backgroundSize = `${spacing}px ${spacing}px`
  gridBgEl.style.backgroundPosition = `${view.x % spacing}px ${view.y % spacing}px`
  const zoom = Math.round(view.scale * 100) + '%'
  if ($('zoom-reset').textContent !== zoom) $('zoom-reset').textContent = zoom
  scheduleVisibilityCheck()
}

function zoomAt(factor, clientX, clientY) {
  const next = Math.max(0.14, Math.min(2.4, view.scale * factor))
  const ratio = next / view.scale
  view.x = clientX - (clientX - view.x) * ratio
  view.y = clientY - (clientY - view.y) * ratio
  view.scale = next
  requestTransform()
}

function fitRect(stageRect, padding = 90) {
  const vw = window.innerWidth - ($('comments-drawer').hidden && $('inspector-drawer').hidden ? 0 : 348)
  const top = window.innerWidth <= 1360 ? 115 : 70
  const vh = window.innerHeight - top - 50
  const s = Math.max(0.16, Math.min(1.15, Math.min((vw - padding * 2) / stageRect.w, (vh - padding * 2) / stageRect.h)))
  view.scale = s
  view.x = padding + (vw - padding * 2 - stageRect.w * s) / 2 - stageRect.x * s
  view.y = top + (vh - padding * 2 - stageRect.h * s) / 2 - stageRect.y * s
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
  if (commentsCtrl.isDrawing()) { ev.preventDefault(); return }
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
    requestTransform()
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
    requestTransform()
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
  if (isTyping(ev.target) || commentsCtrl.isComposing() || ev.metaKey || ev.ctrlKey || ev.altKey) return

  if (stateMode() && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
    ev.preventDefault()
    return stepStates(ev.key === 'ArrowLeft' ? -1 : 1)
  }
  if (stateMode() && stateFocus && ev.key === 'Escape' && view.tool === 'interact') return $('state-grid').click()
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

async function evaluateArtboard(inst, opts = {}) {
  const bundle = await loadBundle(inst.screenId)
  const preset = DEVICE_PRESETS[view.device] || DEVICE_PRESETS.phone
  const locale = inst.overrideLocale || view.locale
  let { screen, session, commands } = replay(bundle, inst, {
    preset, emergencyNumbersRaw,
    scheme: (inst.overrideTheme || view.theme) === 'light' ? 'light' : 'dark',
    env: { locale, rtl: localesMeta.some(l => l.code === locale && l.dir === 'rtl'),
      sizeClass: preset.w < 600 ? 'compact' : 'regular', dynamicType: view.big ? 'accessibility2' : 'large' },
    onCommands: opts.interactiveTap ? performCanvasCommands : null,
  })
  if (inst.nodeId) {
    const extracted = findNodeById(screen, inst.nodeId)
    if (extracted && extracted === screen.dialog) screen = { v: 1, body: [], dialog: extracted }
    else if (extracted && extracted === screen.sheet) screen = { v: 1, body: [], sheet: extracted }
    else if (extracted && typeof extracted.t === 'string') screen = { v: 1, body: [extracted] }
    else {
      inst.fragmentMissing = true
      screen = { v: 1, body: [{ t: 'text', v: `Fragment node #${inst.nodeId} not present in this state`, s: 'sub', tone: 'dim' }] }
    }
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
  if (inst.state) return drawState(inst)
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
    const fixedScheme = ['dark', 'light'].includes(screen?.scheme)
    inst.rootEl.dataset.theme = fixedScheme ? screen.scheme : theme
    inst.mountBody.style.padding = screen?.bleed ? '8px 0 24px' : ''
    inst.mountBody.style.overflowY = screen?.fit ? 'hidden' : ''
    inst.mountBody.classList.toggle('mc-viewport-fit', !!screen?.fit)
    inst.mountBody.classList.toggle('mc-viewport-bleed', !!screen?.bleed)
    inst.rootEl.style.background = screenBackground(screen)
    // Legacy bundles with no scheme can describe a dark page just by its fill.
    if (!screen.scheme && screen.bg) {
      const hex = String(screen.bg).replace(/^radial:/, '').split(',')[0].trim().replace(/^#/, '')
      if (/^[0-9a-f]{6,8}$/i.test(hex)) {
        const [r, g, b] = hex.match(/../g).map(v => parseInt(v, 16) / 255)
        if (0.2126 * r + 0.7152 * g + 0.0722 * b < 0.35) inst.rootEl.dataset.theme = 'dark'
      }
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
    inst.rootEl.classList.toggle("mc-cover", !!screen.sheet?.cv)
    canvasGlass(inst.rootEl)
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
    inst.mainErrors = auditRendered(inst)
    setArtboardErrors(inst)
  } catch (e) {
    inst.mountBody.innerHTML = `<div class="mc-artboard-err">${String(e.message || e)}</div>`
    inst.mainErrors = [`threw: ${String(e.message || e)}`]
    setArtboardErrors(inst)
  }
  inst.matrixPromise = checkingAll ? null : queueMatrix(inst)
}

// ── Long-text matrix: each case again in de / th / big / 320 / dark, by the quick web renderer ──
// The matrix draws the fixture case itself (not the taps or live clock the artboard has since
// collected), so it stays the case's matrix while someone plays with the artboard.
function caseStateOf(inst) {
  if (inst.fixedSpec) return inst.fixedSpec
  const c = (inst.allCases || []).find((x) => x.name === inst.caseName)
  if (!c) return { part: inst.part || '', facts: inst.facts, taps: [], config: inst.config, clock: inst.clock, events: inst.events, scrollY: inst.scrollY }
  return {
    part: c.part || inst.part || '', facts: c.facts || {}, taps: c.taps || [], config: c.config || {},
    clock: Number(c.clock || 0), events: c.events || [], scrollY: Number(c.scrollY || 0),
  }
}

const platformOf = (inst) => inst.overridePlatform || (view.platform === 'both' ? 'ios' : view.platform)

/** The matrix results for one case state of an artboard ([] when a node fragment's node is not in it). */
async function matrixFor(inst, state, platform) {
  try {
    const shadow = { screenId: inst.screenId, nodeId: inst.nodeId, liveClock: 0, ...JSON.parse(JSON.stringify(state)) }
    const screen = await evaluateArtboard(shadow)
    if (shadow.fragmentMissing) return []
    return await renderMatrix(screen, { catalog, catalogRev, platform, variants: matrixVariants, localesMeta })
  } catch (e) {
    return [{ variant: { tag: 'matrix' }, node: null, audit: null, issues: [`threw: ${String(e.message || e)}`] }]
  }
}

// A six-variant audit is secondary to an interactive phone. Keep one
// artboard's variants in flight, and skip stale work from earlier queries.
let matrixTail = Promise.resolve()
function queueMatrix(inst) {
  if (!inst.matrixEl || !matrixVariants.length) return
  const job = matrixTail.then(async () => {
    if (checkingAll || searchTimer || artboardInstances.get(inst.id) !== inst) return
    await runMatrix(inst)
  })
  matrixTail = job.catch(error => setStatus(error.message, 'error'))
  return job
}

async function runMatrix(inst) {
  if (!inst.matrixEl || !matrixVariants.length) return
  const platform = platformOf(inst)
  const state = caseStateOf(inst)
  // Nothing that decides the case's screen changed: the strip already shows it.
  const memo = JSON.stringify([state, bundleGen, catalogRev, platform, view.device, inst.caseName])
  if (memo === inst.matrixMemo) return inst.matrixDone
  inst.matrixMemo = memo
  const seq = (inst.matrixSeq || 0) + 1
  inst.matrixSeq = seq
  inst.matrixDone = (async () => {
    const results = await matrixFor(inst, state, platform)
    if (seq !== inst.matrixSeq || artboardInstances.get(inst.id) !== inst) return
    inst.matrixResults = results
    inst.matrixErrors = results.flatMap((r) => r.issues.map((i) => `${r.variant.tag} · ${i}`))
    drawMatrix(inst, results)
    setArtboardErrors(inst)
  })()
  return inst.matrixDone
}

function drawMatrix(inst, results) {
  const el = inst.matrixEl
  el.replaceChildren()
  for (const r of results) {
    const cell = document.createElement('div')
    cell.className = `mc-mx-cell${r.issues.length ? ' bad' : ''}`
    const head = document.createElement('div')
    head.className = 'mc-mx-head'
    const tag = document.createElement('span')
    tag.className = 'mc-mx-tag'
    tag.textContent = r.variant.tag
    head.append(tag)
    if (r.issues.length) {
      const b = document.createElement('span')
      b.className = 'mc-err-badge'
      b.textContent = `✕ ${r.issues.length}`
      head.append(b)
    }
    cell.title = r.issues.length ? r.issues.join('\n') : `${r.variant.tag}: no problems · click to enlarge`
    cell.append(head)
    if (r.node && r.audit) {
      const frame = document.createElement('div')
      frame.className = 'mc-mx-frame'
      frame.style.setProperty('--w', `${r.audit.width || r.variant.width}px`)
      frame.style.setProperty('--h', `${r.audit.height}px`)
      // The same content can sit in two artboards (a screen's part case and its part fragment).
      frame.append(r.node.isConnected ? r.node.cloneNode(true) : r.node)
      cell.append(frame)
      if (r.issues.length) {
        const list = document.createElement('div')
        list.className = 'mc-mx-issues'
        list.textContent = r.issues.join('\n')
        cell.append(list)
      }
    }
    cell.addEventListener('click', (ev) => { ev.stopPropagation(); cell.classList.toggle('zoomed') })
    el.append(cell)
  }
}

// ── Render errors: caught on every artboard, counted for the whole canvas ──
// Anything the renderer could not draw, or words that did not resolve, is an error: an unknown node,
// a missing icon, a catalog key with no string, a raw format placeholder, "undefined"/"NaN"/"[object
// Object]" in visible text, a fragment whose node is gone, or an exception while evaluating.
const renderErrors = new Map() // artboard id -> { title, caseName, errors }
window.__matchCanvasErrors = renderErrors

function auditRendered(inst) {
  const errs = []
  if (inst.fragmentMissing) errs.push(`fragment node #${inst.nodeId} not in case ${inst.caseName || ''}`)
  inst.fragmentMissing = false
  const roots = [inst.mountBody, inst.mountFoot].filter(Boolean)
  for (const root of roots) {
    for (const m of root.querySelectorAll('.m-icon-missing')) errs.push(m.title || m.textContent.trim())
    const text = root.innerText || ''
    const bad = text.match(/⟦missing⟧[^\n]{0,40}|%(?:\d+\$)?[@dsf]|\bundefined\b|\bNaN\b|\[object Object\]/g)
    if (bad) for (const b of new Set(bad)) errs.push(`text: ${b}`)
  }
  return [...new Set(errs)]
}

function setArtboardErrors(inst) {
  const errs = [...(inst.mainErrors || []), ...(inst.matrixErrors || [])]
  inst.renderErrors = errs
  if (errs.length) renderErrors.set(inst.id, { title: inst.title, caseName: inst.caseName, errors: errs })
  else renderErrors.delete(inst.id)
  inst.el?.classList.toggle('mc-has-error', errs.length > 0)
  if (inst.errEl) {
    inst.errEl.textContent = errs.length ? `✕ ${errs.length}` : ''
    inst.errEl.title = errs.join('\n')
    inst.errEl.style.display = errs.length ? '' : 'none'
  }
  updateErrorPill()
}

function updateErrorPill() {
  let pill = document.querySelector('.mc-error-pill')
  if (!pill) {
    pill = document.createElement('button')
    pill.type = 'button'
    pill.className = 'mc-error-pill'
    pill.onclick = () => {
      const ids = [...renderErrors.keys()]
      if (!ids.length) return
      const i = (ids.indexOf(view.selectedId) + 1) % ids.length
      selectArtboard(ids[i])
      focusArtboard(ids[i])
    }
    document.body.append(pill)
  }
  const n = renderErrors.size
  pill.hidden = n === 0
  pill.textContent = `✕ ${n} artboard${n === 1 ? '' : 's'} with render errors`
  pill.title = [...renderErrors.values()].map((r) => `${r.title}${r.caseName ? ' · ' + r.caseName : ''}: ${r.errors.join('; ')}`).join('\n')
}

/**
 * Every artboard in every fixture case, rendered and audited, with its long-text matrix (the
 * headless check runs this). One entry per (artboard, case, variant) with errors; a variant is ''
 * for the artboard itself. The same screen reached from two artboards is reported once.
 */
window.__matchCanvasCheckAll = async () => {
  const out = []
  const seen = new Set()
  const t0 = performance.now()
  const stats0 = { ...matrixStats }
  let caseCount = 0
  const report = (inst, variant, errors) => {
    if (!errors.length) return
    const key = `${inst.screenId}|${inst.nodeId}|${inst.caseName}|${variant}|${errors.join('|')}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ artboard: inst.title, screenId: inst.screenId, caseName: inst.caseName, variant, errors })
  }
  // Artboards first, one case at a time (they share one live instance); the matrix of every case
  // is collected and drawn afterwards in batches, so the batch shares its frame waits.
  const jobs = []
  checkingAll = true
  try {
  for (const inst of artboardInstances.values()) {
    if (!inst.mountBody || inst.isSubVariant) continue
    // A node fragment is pinned to its own case (other states need not contain the node).
    const cases = inst.allCases?.length && !inst.nodeId ? inst.allCases : [null]
    const saved = { caseName: inst.caseName, part: inst.part, facts: inst.facts, taps: inst.taps, config: inst.config, clock: inst.clock, events: inst.events, scrollY: inst.scrollY }
    for (const c of inst.fixedFacts ? [null] : cases) {
      if (c) Object.assign(inst, {
        caseName: c.name, part: c.part || '', facts: JSON.parse(JSON.stringify(c.facts || {})), taps: JSON.parse(JSON.stringify(c.taps || [])),
        config: JSON.parse(JSON.stringify(c.config || {})), clock: Number(c.clock || 0), events: JSON.parse(JSON.stringify(c.events || [])), scrollY: Number(c.scrollY || 0), liveClock: 0,
      })
      await renderArtboardContent(inst)
      caseCount++
      report(inst, '', inst.mainErrors || [])
      if (inst.matrixEl) jobs.push({ inst, who: { title: inst.title, screenId: inst.screenId, nodeId: inst.nodeId, caseName: inst.caseName }, state: caseStateOf(inst), platform: platformOf(inst) })
    }
    Object.assign(inst, saved)
    await renderArtboardContent(inst)
  }
  } finally {
    checkingAll = false
  }
  for (let i = 0; i < jobs.length; i += 48) {
    const batch = jobs.slice(i, i + 48)
    const results = await Promise.all(batch.map((j) => matrixFor(j.inst, j.state, j.platform)))
    batch.forEach((j, k) => {
      for (const r of results[k]) if (r.issues.length) report(j.who, r.variant.tag, r.issues)
    })
  }
  for (const inst of artboardInstances.values()) if (inst.rendered === true) runMatrix(inst)
  return {
    failures: out,
    cases: caseCount,
    variants: matrixVariants.map((v) => v.tag),
    matrixRendered: matrixStats.rendered - stats0.rendered,
    matrixCached: matrixStats.cached - stats0.cached,
    ms: Math.round(performance.now() - t0),
  }
}
window.__matchCanvasMatrixStats = matrixStats
/** Resolves once every artboard on screen has drawn and its matrix is up to date (for scripts and timing). */
window.__matchCanvasSettled = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 120))
    await Promise.all([...artboardInstances.values()].map((x) => x.matrixPromise))
  }
}

let rebuildSeq = 0

async function createArtboardElement(spec) {
  const isFragment = spec.kind === 'fragment-node' || spec.kind === 'fragment-part'
  const fx = fixtureCache.get(spec.screenId) || await loadFixture(spec.screenId)
  const allCases = fx.cases || []
  const matchingCases = spec.part && spec.kind === 'fragment-part'
    ? allCases.filter((c) => c.part === spec.part)
    : allCases

  const initialCaseObj = spec.state?.fixture || (spec.facts
    ? { name: 'fragment', facts: spec.facts, taps: spec.taps || [], config: spec.config || {}, part: spec.part || '' }
    : (matchingCases.find((c) => c.name === spec.caseName) || matchingCases[0] || { name: 'default', facts: {}, taps: [] }))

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
  const errEl = document.createElement('span')
  errEl.className = 'mc-err-badge'
  errEl.style.display = 'none'
  meta.append(dot, title, errEl, warnEl)
  inst.warnEl = warnEl
  inst.errEl = errEl
  inst.fixedFacts = !!spec.facts
  inst.fixedSpec = spec.facts ? { part: spec.part || '', facts: spec.facts, taps: spec.taps || [], config: spec.config || {}, clock: 0, events: [], scrollY: 0 } : null
  inst.partFilter = spec.part && spec.kind === 'fragment-part' ? spec.part : ''
  inst.isSubVariant = !!spec.isSubVariant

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
  if (isFragment) {
    const context = document.createElement('button')
    context.className = 'mc-ab-btn'
    context.textContent = 'In context'
    context.onclick = e => {
      e.stopPropagation()
      changeSection('states', { screen: inst.screenId, case: inst.nodeId ? spec.id : inst.caseName,
        platform: platformOf(inst), theme: inst.overrideTheme || view.theme })
    }
    ctrls.append(context)
  }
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
  if (matrixVariants.length && spec.matrix !== false) {
    const mx = document.createElement('div')
    mx.className = 'mc-matrix'
    mx.innerHTML = `<div class="mc-mx-status">${matrixVariants.map((v) => v.tag).join(' · ')}…</div>`
    wrap.append(mx)
    inst.matrixEl = mx
  }
  wrap.addEventListener('pointerdown', () => selectArtboard(inst.id))

  inst.el = wrap
  inst.rootEl = matchRoot
  inst.mountBody = bodyEl
  inst.mountFoot = footEl

  artboardInstances.set(inst.id, inst)
  inst.overlay = overlay
  commentsCtrl.registerOverlay(inst.id, overlay, canvasBox)

  return wrap
}

// States use ordinary Canvas artboards. Only the visible batch is mounted.
const stateBatch = 48
let stateRows = [], filteredStates = [], stateStart = 0, stateFocus = false
let previousTheme = 'light', stateTheme = 'both'
const stateMode = () => view.section === 'states'

// Only settled, untouched thumbnails are reusable. Focused sessions own their
// mutable facts, taps and scroll position and are always created from scratch.
const thumbnails = new Map()
const previewHosts = new Map()
let searchTimer
const stateIndex = new WeakMap()

// Search immutable labels, never the rendered phones. Replacing the fixture
// array on live reload invalidates both the index and its query results.
function matchingStates() {
  let index = stateIndex.get(stateRows)
  if (!index) {
    const entries = stateRows.map(row => ({
      label: [row.id, row.part, row.name].join(' ').toLowerCase(),
      ios: { ...row, platform: 'ios' }, android: { ...row, platform: 'android' },
    }))
    index = { entries, queries: new Map() }
    stateIndex.set(stateRows, index)
  }
  const query = view.search.toLowerCase().trim().replace(/\s+/g, ' ')
  const key = [view.theme, view.platform, query].join('|')
  if (index.queries.has(key)) return index.queries.get(key)
  const terms = query.split(' ')
  const results = []
  for (const entry of index.entries) {
    if (view.theme !== 'both' && entry.ios.mode !== view.theme) continue
    if (!terms.every(term => entry.label.includes(term))) continue
    if (view.platform !== 'android') results.push(entry.ios)
    if (view.platform !== 'ios') results.push(entry.android)
  }
  index.queries.set(key, results)
  if (index.queries.size > 64) index.queries.delete(index.queries.keys().next().value)
  return results
}

function applySearch() {
  clearTimeout(searchTimer)
  searchTimer = null
  if (!stateMode()) return rebuildStage({ reframe: true })
  if (!stateRows.length || stateFocus || stateStart) return showStates()
  const results = matchingStates()
  // Refining a query commonly leaves the whole first page unchanged.
  const samePage = stageEl.querySelector('.mc-state-overview') &&
    Math.min(stateBatch, results.length) === Math.min(stateBatch, filteredStates.length) &&
    results.slice(0, stateBatch).every((row, i) => filteredStates[i] === row)
  if (!samePage) return showStates()
  scheduleVisibilityCheck()
  filteredStates = results
  updateStateRange(Math.min(stateBatch, results.length))
  updateStateURL(results[0])
}

function updateStateRange(size) {
  $('state-grid').hidden = !stateFocus
  $('state-prev').disabled = !stateStart
  $('state-next').disabled = stateStart + size >= filteredStates.length
  const range = stateFocus ? stateStart + 1 : (stateStart + 1) + '–' + (stateStart + size)
  $('state-count').textContent = size ? range + ' / ' + filteredStates.length : '0 states'
}

let thumbnailRows, thumbnailSettings, gridPosition
const pendingScreens = new WeakMap()
function clearStage() {
  clearTimeout(warmTimer)
  warmTimer = null
  for (const [id, inst] of artboardInstances) {
    if (inst.cacheable && inst.settled) {
      // Do not let one retained phone keep its entire detached grid alive.
      inst.el.remove()
      inst.el.onclick = inst.el.onkeydown = null
      thumbnails.set(id, inst)
      if (thumbnails.size > 2 * stateBatch) thumbnails.delete(thumbnails.keys().next().value)
    }
    clearLiveTimer(inst)
    commentsCtrl.unregisterOverlay(id)
    renderErrors.delete(id)
  }
  artboardInstances.clear()
  stageEl.replaceChildren()
  updateErrorPill()
  if (!stateMode()) {
    thumbnails.clear()
    previewHosts.clear()
  }
}

function changeSection(section, target) {
  clearTimeout(searchTimer)
  searchTimer = null
  const entering = section === 'states'
  if (entering !== stateMode()) {
    if (entering) previousTheme = view.theme
    else stateTheme = view.theme
    view.theme = entering ? (target?.theme === 'cockpit' ? 'dark' : target?.theme || stateTheme) : previousTheme
    $('ctrl-theme').value = view.theme
    $('ctrl-theme').querySelector('[value="both"]').hidden = !entering
    $('ctrl-theme').querySelector('[value="cockpit"]').hidden = entering
    $('state-pages').hidden = !entering
    if (entering && !document.getElementById('palette-editor')) setupPaletteEditor($('edit-palette'))
    if (!entering) document.getElementById('palette-editor')?.hidePopover()
    view.scale = .62
    view.selectedId = null
    if (!entering) {
      history.replaceState(null, '', '/')
      setStatus(workspace.project.totalCases + ' cases')
    }
  }
  view.section = section
  document.querySelectorAll('[data-section]').forEach(b => b.classList.toggle('active', b.dataset.section === section))
  if (target) {
    if (!target.keepSearch) view.search = $('search').value = ''
    view.platform = $('ctrl-platform').value = target.platform
  }
  if (entering) return showStates(target)
  return rebuildStage({ reframe: true })
}

async function showStates(target = null) {
  gridPosition = null
  const seq = ++rebuildSeq
  try {
    if (!stateRows.length) {
      setStatus('Loading states…', 'building')
      // Typing during startup shares a single load. Rebuilds replace the row
      // array, so an earlier request cannot supply the next revision.
      const revision = stateRows
      if (!pendingScreens.has(revision)) {
        const loading = Promise.all(workspace.screens.map(async ({ id }) => {
          const [bundle, fx] = await Promise.all([loadBundle(id), loadFixture(id)])
          if (!fx.cases?.length) throw Error('Missing fixture cases for ' + id)
          return { id, bundle, cases: fx.cases }
        }))
        pendingScreens.set(revision, loading.finally(() => pendingScreens.delete(revision)))
      }
      const screens = await pendingScreens.get(revision)
      if (seq !== rebuildSeq) return
      stateRows = listStates({ screens, fragments: workspace.fragments.filter(f => f.nodeId) })
    }
    filteredStates = matchingStates()
    stateStart = target ? filteredStates.findIndex(r => r.id === target.screen && r.name === target.case &&
      (!target.mode || target.mode === r.mode) && (!target.lane || target.lane === r.platform)) : 0
    stateFocus = stateStart >= 0 && !!target
    if (stateStart < 0) { stateStart = 0; throw Error('Fragment case not found') }
    return await paintStates()
  } catch (error) {
    if (seq === rebuildSeq && stateMode()) setStatus(error.message, 'error')
    return { error: error.message }
  }
}

function refreshStates() {
  const current = stateFocus && filteredStates[stateStart]
  return showStates(current ? { screen: current.id, case: current.name,
    mode: view.theme === 'both' ? current.mode : view.theme,
    lane: view.platform === 'both' ? current.platform : view.platform } : null)
}

function drawState(inst, batch = false, hosts) {
  const preset = DEVICE_PRESETS[view.device]
  inst.rendered = true
  if (!batch) inst.cacheable = false
  try {
    const result = renderState(inst, { view, preset, catalog, rows: stateRows, hosts,
      rtl: localesMeta.find(l => l.code === view.locale)?.dir === 'rtl',
      onTap(action, arg = '') {
        if (!stateFocus || view.tool !== 'interact') return
        inst.taps.push([action, arg])
        drawState(inst)
      },
    })
    inst.runMeasures = result.runMeasures
    inst.warningsPromise = result.warningsPromise.then(warnings => {
      inst.layoutWarnings = warnings
      inst.warnEl.textContent = '⚠ ' + warnings.length
      inst.warnEl.title = warnings.map(w => w.msg).join('\n')
      inst.warnEl.style.display = warnings.length ? '' : 'none'
    })
    inst.mainErrors = batch ? [] : auditRendered(inst)
  } catch (error) {
    inst.mainErrors = [error.message]
    inst.mountBody.textContent = error.message
  }
  if (!batch) setArtboardErrors(inst)
  if (view.selectedId === inst.id) syncInspector(inst)
}

function layoutStates() {
  const grid = stageEl.querySelector('.mc-state-grid')
  if (!grid?.children.length) return
  const available = window.innerWidth - ($('comments-drawer').hidden && $('inspector-drawer').hidden ? 0 : 348)
  const columns = Math.min(grid.children.length, Math.max(1, Math.floor(available / 215)))
  grid.style.setProperty('--columns', columns)
  if (stateFocus) focusArtboard(grid.firstElementChild.dataset.artboardId)
  else {
    view.scale = Math.max(.14, Math.min(.68, (available - 76) / ((view.width + 58) * columns - 36)))
    view.x = (available - grid.offsetWidth * view.scale) / 2 - 140 * view.scale
    view.y = (window.innerWidth <= 1360 ? 122 : 78) - 120 * view.scale
    applyTransform()
  }
}

window.addEventListener('resize', layoutStates)
const drawerObserver = new MutationObserver(layoutStates)
for (const id of ['comments-drawer', 'inspector-drawer']) {
  drawerObserver.observe($(id), { attributeFilter: ['hidden'] })
}

function updateStateURL(row) {
  const params = new URLSearchParams({ platform: view.platform, theme: view.theme })
  if (view.search) params.set('q', view.search)
  if (view.big) params.set('big', '1')
  if (stateFocus) {
    for (const [key, value] of Object.entries({ focus: '1', screen: row.id, case: row.name, mode: row.mode, lane: row.platform })) {
      params.set(key, value)
    }
  }
  history.replaceState(null, '', '/states?' + params)
}

async function paintStates(exhaustive = false) {
  const seq = ++rebuildSeq
  const started = performance.now()
  const batch = filteredStates.slice(stateStart, stateStart + (stateFocus ? 1 : stateBatch))
  clearStage()
  const settings = [view.device, view.platform, view.locale, view.big, view.parity, catalogRev].join('|')
  if (exhaustive || thumbnailRows !== stateRows || thumbnailSettings !== settings) {
    thumbnails.clear()
    previewHosts.clear()
    thumbnailRows = stateRows
    thumbnailSettings = settings
  }
  updateStateRange(batch.length)
  updateStateURL(batch[0])
  if (!batch.length) { setStatus('No matching states'); return }
  const grid = document.createElement('div')
  grid.className = stateFocus || exhaustive ? 'mc-state-grid' : 'mc-state-grid mc-state-overview'
  grid.style.setProperty('--board-width', (view.width + 22) + 'px')
  const instances = []
  for (const [index, row] of batch.entries()) {
    const id = ['state', row.id, row.name, row.mode, row.platform].join('::')
    const label = [row.id, row.part, row.name].filter(Boolean).join(' · ').replaceAll('_', ' ')
    const cached = !stateFocus && thumbnails.get(id)
    if (cached) {
      thumbnails.delete(id)
      artboardInstances.set(id, cached)
      commentsCtrl.registerOverlay(id, cached.overlay, cached.overlay.parentElement)
      cached.el.classList.toggle('selected', view.selectedId === id)
      if (cached.mainErrors.length) setArtboardErrors(cached)
    }
    const el = cached ? cached.el : await createArtboardElement({ id, screenId: row.id, title: label, kind: 'state',
      state: row, part: row.part, caseName: row.name, nodeId: row.nodeId,
      overrideTheme: row.mode, overridePlatform: row.platform, isSubVariant: true, matrix: false,
      platformBadge: (view.platform === 'both' ? row.platform + ' · ' : '') + row.mode })
    if (seq !== rebuildSeq) return
    const inst = artboardInstances.get(id)
    inst.state = row
    inst.mountBody.className = 'mc-state-body'
    inst.cacheable = !stateFocus && !exhaustive
    inst.rendered = !!cached
    inst.rootEl.style.width = view.width + 'px'
    inst.rootEl.style.height = view.height + 'px'
    el.title = label
    if (!stateFocus) {
      el.tabIndex = 0
      const focus = () => {
        if (view.tool !== 'interact' || spaceHeld || zHeld) return
        gridPosition = { start: stateStart, x: view.x, y: view.y, scale: view.scale,
          width: innerWidth, height: innerHeight }
        stateStart += index
        stateFocus = true
        paintStates()
      }
      el.onclick = focus
      el.onkeydown = e => { if (e.key === 'Enter') focus() }
    }
    grid.append(el)
    instances.push(inst)
  }
  stageEl.append(grid)
  layoutStates()
  if (!stateFocus && gridPosition) {
    const { start, x, y, scale, width, height } = gridPosition
    gridPosition = null
    if (stateStart === start && width === innerWidth && height === innerHeight) {
      Object.assign(view, { x, y, scale })
      applyTransform()
    }
  }
  if (!exhaustive && !stateFocus) {
    setStatus(batch.length + ' states' + (renderErrors.size ? ' · ' + renderErrors.size + ' issues' : ''), renderErrors.size ? 'error' : 'ok')
    mountVisibleArtboards()
    return
  }
  return renderStateBatch(instances, seq, started)
}

async function renderStateBatch(instances, seq, started, warming = false) {
  const hosts = instances[0]?.cacheable ? previewHosts : new Map()
  for (const inst of instances) drawState(inst, true, hosts)
  await settleStates(instances)
  if (seq !== rebuildSeq) return
  const failures = [], warnings = []
  for (const inst of instances) {
    inst.settled = true
    inst.mainErrors.push(...auditRendered(inst))
    if (inst.mainErrors.length) setArtboardErrors(inst)
    const label = [inst.title, inst.overrideTheme, inst.overridePlatform].join(' · ')
    for (const message of inst.mainErrors) failures.push({ label, message })
    if (inst.layoutWarnings.length) warnings.push({ label, messages: inst.layoutWarnings.map(w => w.msg) })
  }
  if (warming) return
  const ms = Math.round(performance.now() - started)
  const count = artboardInstances.size
  const issues = renderErrors.size
  setStatus(count + (stateFocus ? ' state' : ' states') + ' · ' + ms + ' ms' + (issues ? ' · ' + issues + ' issues' : ''), issues ? 'error' : 'ok')
  return { failures, warnings, ms }
}

function stepStates(direction) {
  const next = stateStart + direction * (stateFocus ? 1 : stateBatch)
  if (next < 0 || next >= filteredStates.length) return
  stateStart = next
  paintStates()
}

async function checkStates(first) {
  if (first?.error) throw Error(first.error)
  if (!filteredStates.length) throw Error('No matching states')
  stateFocus = false
  const result = { states: filteredStates.length, failures: [], warnings: [], renderMs: 0 }
  for (let i = 0; i < filteredStates.length; i += stateBatch) {
    stateStart = i
    const batch = await paintStates(true)
    result.failures.push(...batch.failures)
    result.warnings.push(...batch.warnings)
    result.renderMs += batch.ms
  }
  return result
}

async function rebuildStage({ reframe = false } = {}) {
  if (stateMode()) return refreshStates()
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

  clearStage()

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
            matrix: false,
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
        lanes: ['ios', 'android'],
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
  if (stateMode()) return refreshStates()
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
  commentsCtrl.cancelDrawing()
  view.tool = tool
  if (tool !== 'interact') for (const inst of artboardInstances.values()) clearLiveTimer(inst)
  viewportEl.dataset.tool = tool
  document.querySelectorAll('button[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool))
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
    const saved = c.view ?? {}
    const device = Object.keys(DEVICE_PRESETS).find(key => DEVICE_PRESETS[key].w === saved.width)
    if (device) {
      view.device = $('ctrl-width').value = device
      view.width = DEVICE_PRESETS[device].w
      view.height = DEVICE_PRESETS[device].h
    }
    if (saved.locale && [...$('ctrl-locale').options].some(o => o.value === saved.locale)) {
      view.locale = $('ctrl-locale').value = saved.locale
    }
    view.big = $('ctrl-big').checked = !!saved.big
    const platform = saved.platform || 'ios'
    const theme = saved.theme || 'light'
    if (c.artboardId?.startsWith('state::')) {
      if (stateMode()) view.theme = $('ctrl-theme').value = theme
      await changeSection('states', { screen: c.screenId, case: c.caseName, mode: theme, lane: platform, platform, theme })
      return
    }
    view.search = $('search').value = ''
    view.platform = $('ctrl-platform').value = c.artboardId?.endsWith('::android') ? 'both' : platform
    previousTheme = view.theme = $('ctrl-theme').value = theme
    const [base, variant] = c.artboardId.split('::')
    view.nativeId = null
    view.compareId = variant === 'cmp' ? base : null
    if (variant === 'case') view.collapsed.delete(base)
    else if (c.caseName && !variant || variant === 'android') view.collapsed.add(base)
    await changeSection('all')
    const picker = artboardInstances.get(base)?.el.querySelector('.mc-ab-case')
    if (picker && picker.value !== c.caseName && [...picker.options].some(o => o.value === c.caseName)) {
      picker.value = c.caseName
      picker.dispatchEvent(new Event('change'))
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
      bundleGen++
      stateRows = []
      rerenderVisibleArtboards()
      setStatus(`rebuilt in ${msg.ms} ms`, 'ok')
    } else if (msg.type === 'fixture') {
      fixtureCache.delete(msg.screenId)
      stateRows = []
      if (stateMode()) return refreshStates()
      for (const inst of artboardInstances.values()) {
        if (inst.screenId === msg.screenId && inst.rendered === true) {
          const fx = await loadFixture(msg.screenId)
          inst.allCases = inst.partFilter ? (fx.cases || []).filter((c) => c.part === inst.partFilter) : (fx.cases || [])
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
      catalogRev++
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
    if (opts.parity) {
      if (!inst.lastScreen || inst.rootEl.querySelector('.mc-artboard-error')) throw Error('Artboard failed to render')
      const { pg, sheet } = inst.lastScreen
      document.querySelector('[data-parity-target]')?.removeAttribute('data-parity-target')
      inst.rootEl.setAttribute('data-parity-target', '')
      return { pages: (pg || []).map(page => page.id), sheet: sheet?.id, warnings }
    }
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
  matrixVariants = resolveMatrixVariants(ws.matrix, localesMeta)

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
  for (const btn of document.querySelectorAll('button[data-tool]')) {
    btn.setAttribute('aria-label', btn.textContent.trim())
    btn.onclick = () => setTool(btn.dataset.tool)
  }
  for (const btn of document.querySelectorAll('[data-section]')) {
    btn.onclick = () => changeSection(btn.dataset.section)
  }
  $('state-prev').onclick = () => stepStates(-1)
  $('state-next').onclick = () => stepStates(1)
  $('state-grid').onclick = () => {
    stateFocus = false
    stateStart -= stateStart % stateBatch
    paintStates()
  }
  const search = $('search')
  search.oninput = event => {
    clearTimeout(searchTimer)
    searchTimer = null
    if (event.isComposing) return
    view.search = search.value
    // Input feedback must make the next paint even on a heavy map grid.
    // Only replay fixtures after a pause, or immediately on Enter.
    if (stateMode() && stateRows.length) {
      const count = matchingStates().length
      $('state-count').textContent = count + (count === 1 ? ' match' : ' matches')
    }
    searchTimer = setTimeout(applySearch, 130)
  }
  search.oncompositionend = () => search.oninput({ isComposing: false })
  search.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing && searchTimer) applySearch()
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
    bundleGen++
    stateRows = []
    rerenderVisibleArtboards()
    setStatus(`rebuilt in ${r.ms} ms`)
  }

  $('zoom-in').onclick = () => zoomAt(1.22, window.innerWidth / 2, window.innerHeight / 2)
  $('zoom-out').onclick = () => zoomAt(1 / 1.22, window.innerWidth / 2, window.innerHeight / 2)
  $('zoom-reset').onclick = () => { view.scale = 1; applyTransform() }
  $('zoom-fit').onclick = fitAll
  $('zoom-focus').onclick = () => view.selectedId && focusArtboard(view.selectedId)

  let first
  if (location.pathname === '/states') {
    view.search = $('search').value = params.get('q') || ''
    view.platform = $('ctrl-platform').value = ['android', 'both'].includes(params.get('platform')) ? params.get('platform') : 'ios'
    stateTheme = ['light', 'dark'].includes(params.get('theme')) ? params.get('theme') : 'both'
    first = await changeSection('states', params.has('focus') ? {
      screen: params.get('screen'), case: params.get('case'), platform: view.platform, theme: stateTheme,
      mode: params.get('mode'), lane: params.get('lane'), keepSearch: true,
    } : null)
  } else await rebuildStage()
  await commentsCtrl.refresh()
  applyTransform()
  connectEvents()
  return first
}

const ready = init()
ready.catch(e => setStatus('Init failed: ' + e.message, 'error'))
window.checkAll = async () => checkStates(await ready)
