import * as context from '/api/state-context.js'
import { evaluateState } from './state-cases.js'
import { renderMatchScreen } from '/match/renderer.js'
import { renderSlot } from '/match/slots.js'

function add(parent, cls) {
  const node = document.createElement('div')
  node.className = cls
  parent.append(node)
  return node
}

let gradientId = 0
// SVG paint servers in two different artboards must not share a theme.
function isolateGradients(phone) {
  for (const gradient of phone.querySelectorAll('svg linearGradient[id]')) {
    const svg = gradient.ownerSVGElement
    const old = 'url(#' + gradient.id + ')'
    gradient.id += '-' + gradientId++
    for (const attr of ['fill', 'stroke']) {
      for (const el of svg.querySelectorAll('[' + attr + '="' + old + '"]')) {
        el.setAttribute(attr, 'url(#' + gradient.id + ')')
      }
    }
  }
}

export function renderState(inst, { view, preset, catalog, rows, hosts, rtl, onTap }) {
  const phone = inst.mountBody
  const platform = inst.overridePlatform
  const { mode } = inst.state
  const options = { preset, env: { locale: view.locale, rtl, sizeClass: preset.w < 600 ? 'compact' : 'regular',
    dynamicType: view.big ? 'accessibility2' : 'large' } }
  const row = evaluateState({ ...inst.state, fixture: inst }, context, options)
  const { screen } = row
  inst.lastScreen = screen
  inst.commands = row.commands
  const effective = ['light', 'dark'].includes(screen.scheme) ? screen.scheme : mode
  Object.assign(inst.rootEl.dataset, { theme: effective, platform, mode: view.parity ? 'parity' : 'rich' })
  inst.rootEl.dir = rtl ? 'rtl' : 'ltr'
  inst.rootEl.style.width = preset.w + 'px'
  inst.rootEl.style.height = preset.h + 'px'
  inst.bezelEl.dataset.device = preset.kind
  phone.replaceChildren()
  const renders = []
  function draw(s, placement = 'page') {
    const layer = add(phone, 'surface ' + placement)
    const container = add(layer, 'content mc-screen-viewport')
    const footContainer = add(layer, 'foot mc-screen-foot')
    renders.push(renderMatchScreen(s, { catalog, container, footContainer, platform, big: view.big,
      locale: view.locale, slotMode: inst.rootEl.dataset.mode, hidePeekDivider: true, onTap }))
    const dialog = container.querySelector('.m-dialog-scrim')
    if (dialog) phone.append(dialog)
    return layer
  }
  function host(key, name) {
    const bg = rows.find(r => r.id === key && r.name === name && r.mode === mode)
    if (!bg) throw Error('Missing host fixture ' + key + '/' + name)
    // A batch shares viewport and locale. Key by the actual fixture row
    // (including its theme), and never share a mutable session or DOM.
    if (!hosts) return evaluateState(bg, {}, options).screen
    if (!hosts.has(bg)) hosts.set(bg, evaluateState(bg, {}, options).screen)
    return structuredClone(hosts.get(bg))
  }
  const shade = () => add(phone, 'shade')
  function over(bg, placement = 'sheet') {
    draw(bg)
    shade()
    draw(screen, placement)
  }
  function map() {
    const svg = renderSlot({ slot: 'trail_map_card' }, {}).querySelector('svg')
    svg.classList.add('map')
    svg.setAttribute('preserveAspectRatio', 'xMidYMid slice')
    phone.append(svg)
  }
  if (context.compose) context.compose(row, { phone, draw, host, over, map, shade })
  else draw(screen)
  if (row.nodeId) {
    const el = phone.querySelector('[data-match-id="' + CSS.escape(row.nodeId) + '"]') || phone.querySelector('[role="alertdialog"],[role="dialog"]')
    if (!el) throw Error('Missing fragment #' + row.nodeId)
    el.classList.add('target')
  }
  isolateGradients(phone)
  return {
    runMeasures: () => renders.forEach(r => r.runMeasures()),
    warningsPromise: Promise.all(renders.map(r => r.warningsPromise)).then(results => results.flat()),
  }
}

export async function settleStates(instances) {
  await Promise.all(instances.map(inst => inst.warningsPromise))
  await document.fonts.ready
  await Promise.all(instances.flatMap(inst => [...inst.rootEl.querySelectorAll('.m-icon-sf img')].map(img => img.decode().catch(() => {}))))
  for (const inst of instances) inst.runMeasures?.()
  await new Promise(resolve => requestAnimationFrame(resolve))
  for (const inst of instances) {
    const phone = inst.mountBody
    const target = phone.querySelector('.target')
    const scroll = target?.closest('.content')
    if (scroll) scroll.scrollTop = Math.max(0, target.offsetTop - 80)
    const missing = phone.textContent.match(/⟦[^⟧]+⟧/g)
    if (missing) inst.mainErrors.push('Missing text ' + missing.join(', '))
    for (const el of phone.querySelectorAll('.content,.foot')) {
      if (el.scrollWidth > el.clientWidth + 1) inst.mainErrors.push('Content overflow ' + el.scrollWidth + '/' + el.clientWidth)
    }
  }
}
