import { canvasGlass, screenBackground } from './glass.js'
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
  inst.rootEl.style.background = screenBackground(screen)
  inst.rootEl.dir = rtl ? 'rtl' : 'ltr'
  inst.rootEl.style.width = preset.w + 'px'
  inst.rootEl.style.height = preset.h + 'px'
  inst.bezelEl.dataset.device = preset.kind
  phone.replaceChildren()
  phone.dataset.palette = mode
  const renders = []
  function draw(s, placement = 'page') {
    const layer = add(phone, 'surface ' + placement)
    if (placement === 'page') layer.style.background = screenBackground(s)
    const container = add(layer, 'content mc-screen-viewport')
    const footContainer = add(layer, 'foot mc-screen-foot')
    if (s.footFloat) footContainer.classList.add('mc-foot-float')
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
  inst.rootEl.classList.toggle("mc-cover", !!screen.sheet?.cv)
  canvasGlass(inst.rootEl)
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

// Scope edits to one appearance and keep them alive across fixture replays.
export function setupPaletteEditor(button) {
  if (!context.palettes) return
  button.hidden = false
  const panel = add(document.body, 'mc-palettes')
  panel.id = 'palette-editor'
  panel.setAttribute('popover', 'auto')
  const draft = structuredClone(context.palettes)
  const style = document.createElement('style')
  document.head.append(style)
  function apply() {
    style.textContent = Object.entries(draft).map(([mode, values]) =>
      '.mc-state-body[data-palette="' + mode + '"] {' +
      Object.entries(values).map(([key, value]) => '--' + key + ':' + value + ';').join('') + '}'
    ).join('\n')
  }
  const form = document.createElement('form')
  panel.append(form)
  for (const [mode, values] of Object.entries(draft)) {
    const column = add(form, 'mc-swatches')
    column.textContent = mode
    for (const [key, color] of Object.entries(values)) {
      const label = document.createElement('label')
      label.textContent = key
      const input = document.createElement('input')
      input.type = 'color'
      input.defaultValue = color
      const hex = document.createElement('input')
      hex.type = 'text'
      hex.maxLength = 7
      hex.defaultValue = color
      hex.setAttribute('aria-label', mode + ' ' + key + ' hex')
      input.oninput = () => { hex.value = values[key] = input.value; apply() }
      hex.oninput = () => {
        if (!/^#[a-f0-9]{6}$/i.test(hex.value)) return
        input.value = values[key] = hex.value
        apply()
      }
      hex.onblur = () => { hex.value = values[key] }
      label.append(input)
      column.append(label, hex)
    }
  }
  const reset = document.createElement('button')
  reset.textContent = 'Reset'
  reset.onclick = () => {
    for (const mode in draft) Object.assign(draft[mode], context.palettes[mode])
    form.reset()
    apply()
  }
  const save = document.createElement('a')
  save.textContent = 'Export JSON'
  save.download = 'palettes.json'
  save.href = '#'
  save.onclick = () => { save.href = 'data:application/json,' + encodeURIComponent(JSON.stringify(draft, null, 2)) }
  panel.append(reset, save)
  apply()
}
