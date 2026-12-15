import { replay, findNodeById } from './replay.js'

// Enumerate once. Only the current page and its background fixtures need sessions.
export function listStates({ screens, fragments = [] }) {
  const rows = []
  for (const { id, bundle, cases } of screens) {
    let compiled = bundle
    if (typeof bundle === 'string') {
      const sandbox = {}
      new Function('globalThis', bundle)(sandbox)
      compiled = sandbox.__matchBundle
    }
    if (compiled?.id !== id) throw Error('Invalid bundle for ' + id)
    const named = fragments.filter(f => f.screenId === id).map(f => {
      const source = f.facts ? f : cases.find(c => c.name === f.caseName)
      if (!source) throw Error('Missing fixture for ' + f.id)
      return { ...source, name: f.id, nodeId: f.nodeId }
    })
    for (const c of [...cases, ...named]) {
      for (const mode of ['light', 'dark']) {
        rows.push({ id, part: c.part || '', mode, name: c.name, nodeId: c.nodeId, fixture: c, compiled })
      }
    }
  }
  return rows
}

export function evaluateState(row, context, options = {}) {
  const { id, part, mode, fixture, compiled } = row
  const { screen, session, commands } = replay(compiled, { ...fixture, screenId: id }, { scheme: mode, strict: true, ...options })
  if (row.nodeId && !findNodeById(screen, row.nodeId)) throw Error('Missing fragment #' + row.nodeId)
  const parts = {}
  for (const key of context.companions?.(id, part) || []) {
    parts[key] = key === part ? screen : JSON.parse(session.screenJson(key))
  }
  return { ...row, screen, parts, commands }
}
