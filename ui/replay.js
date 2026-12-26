export function findNodeById(node, targetId) {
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

export function replay(bundle, inst, { preset = { w: 390, h: 844 }, emergencyNumbersRaw, onCommands, scheme, env, strict = false } = {}) {
  const session = bundle.createSession()
  session.setConfig('viewport', JSON.stringify({ w: preset.w, h: preset.h, top: preset.kind === 'watch' ? 24 : 59, bottom: preset.kind === 'watch' ? 0 : 34 }))
  const cfg = { ...(inst.config || {}) }
  if (inst.screenId === 'help' && emergencyNumbersRaw && !cfg.numbers) {
    cfg.numbers = emergencyNumbersRaw
  }
  for (const [k, v] of Object.entries(cfg)) {
    const ok = session.setConfig(k, typeof v === 'string' ? v : JSON.stringify(v))
    if (strict && !ok) throw Error('config refused: ' + k)
  }
  if (env?.locale) session.setConfig('locale', JSON.stringify(env.locale))
  if (scheme) session.setConfig('env', JSON.stringify({ scheme, w: preset.w, h: preset.h, ...env }))
  if (!session.update(JSON.stringify(inst.facts || {})) && strict) throw Error('facts refused')
  // Prime closure actions on initial render before replaying taps
  session.screenJson(inst.part || '')

  const commands = []
  for (const [i, [a, x, expected]] of (inst.taps || []).entries()) {
    const handled = session.tap(a, x || '')
    if (strict && !!handled === (expected === 'refused')) throw Error('Unexpected tap result for ' + a)
    if (!handled) commands.push({ _unhandled: true, action: a, arg: x })
    const drained = JSON.parse(session.commandsJson() || '[]')
    commands.push(...drained)
    if (onCommands && i === (inst.taps || []).length - 1) onCommands(drained)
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
  return { screen, session, commands }
}
