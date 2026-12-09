import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Append-only JSONL comment log compatible with studio-kit's feedback model:
 * - Events: CommentAdded, ReplyAdded, CommentClaimed, CommentResolved, CommentReopened, CommentDeleted
 * - Cursor: monotonically increasing integer log position for at-least-once MCP agent delivery
 * - Anchor: Match-native { screenId, caseName, part, fragmentId, view, x, y, shape, node }
 */
export function createCommentStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true })
  const logFile = path.join(dataDir, 'comments.jsonl')
  const cursorsFile = path.join(dataDir, 'cursors.json')

  const waiters = new Set()
  const listeners = new Set()

  let events = []
  let cursors = {}

  function load() {
    events = []
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        try {
          events.push(JSON.parse(line))
        } catch {
          // skip malformed trailing line
        }
      }
    }
    if (fs.existsSync(cursorsFile)) {
      try {
        cursors = JSON.parse(fs.readFileSync(cursorsFile, 'utf8')) || {}
      } catch {
        cursors = {}
      }
    }
  }

  load()

  function appendEvent(ev) {
    const entry = { seq: events.length + 1, at: new Date().toISOString(), ...ev }
    events.push(entry)
    fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8')
    for (const fn of listeners) {
      try { fn(entry) } catch { /* ignore */ }
    }
    for (const w of [...waiters]) {
      if (entry.seq > w.since) {
        waiters.delete(w)
        clearTimeout(w.timer)
        w.resolve()
      }
    }
    return entry
  }

  function saveCursors() {
    fs.writeFileSync(cursorsFile, JSON.stringify(cursors, null, 2) + '\n', 'utf8')
  }

  function materialize() {
    const byId = new Map()
    let nextNumber = 1
    for (const ev of events) {
      if (ev.type === 'CommentAdded') {
        const c = {
          id: ev.id,
          number: nextNumber++,
          artboardId: ev.artboardId,
          screenId: ev.screenId,
          caseName: ev.caseName || '',
          part: ev.part || '',
          fragmentId: ev.fragmentId || '',
          version: ev.version || '',
          view: ev.view || {},
          x: ev.x,
          y: ev.y,
          shape: ev.shape || null,
          node: ev.node || null,
          text: ev.text,
          by: ev.by || 'Developer',
          status: 'open',
          claimedBy: null,
          claimedUntil: null,
          createdAt: ev.at,
          updatedSeq: ev.seq,
          replies: [],
        }
        byId.set(c.id, c)
      } else if (ev.type === 'ReplyAdded') {
        const c = byId.get(ev.id)
        if (c) {
          c.replies.push({
            by: ev.by || 'Developer',
            kind: ev.kind || 'human',
            text: ev.text,
            at: ev.at,
          })
          c.updatedSeq = ev.seq
        }
      } else if (ev.type === 'CommentClaimed') {
        const c = byId.get(ev.id)
        if (c) {
          c.claimedBy = ev.by
          c.claimedUntil = ev.until
          c.updatedSeq = ev.seq
        }
      } else if (ev.type === 'CommentResolved') {
        const c = byId.get(ev.id)
        if (c) {
          c.status = ev.status || 'resolved'
          c.claimedBy = null
          c.claimedUntil = null
          if (ev.reply) {
            c.replies.push({
              by: ev.by || 'Agent',
              kind: ev.kind || 'agent',
              text: ev.reply,
              at: ev.at,
            })
          }
          c.updatedSeq = ev.seq
        }
      } else if (ev.type === 'CommentReopened') {
        const c = byId.get(ev.id)
        if (c) {
          c.status = 'open'
          c.updatedSeq = ev.seq
        }
      } else if (ev.type === 'CommentDeleted') {
        byId.delete(ev.id)
      }
    }
    return [...byId.values()]
  }

  function headSeq() {
    return events.length
  }

  function list({ status, screenId, artboardId, since } = {}) {
    let items = materialize()
    if (status && status !== 'all') items = items.filter((c) => c.status === status)
    if (screenId) items = items.filter((c) => c.screenId === screenId)
    if (artboardId) items = items.filter((c) => c.artboardId === artboardId)
    if (typeof since === 'number' && since > 0) items = items.filter((c) => c.updatedSeq > since)
    return items
  }

  function add(input) {
    const text = String(input.text || '').trim()
    if (!text) throw new Error('Comment text is required')
    const id = 'c_' + crypto.randomBytes(6).toString('hex')
    appendEvent({
      type: 'CommentAdded',
      id,
      artboardId: String(input.artboardId || input.screenId || ''),
      screenId: String(input.screenId || ''),
      caseName: String(input.caseName || ''),
      part: String(input.part || ''),
      fragmentId: String(input.fragmentId || ''),
      version: String(input.version || ''),
      view: input.view || {},
      x: typeof input.x === 'number' ? Number(input.x.toFixed(4)) : undefined,
      y: typeof input.y === 'number' ? Number(input.y.toFixed(4)) : undefined,
      shape: input.shape || null,
      node: input.node || null,
      text,
      by: String(input.by || 'Developer'),
    })
    return materialize().find((c) => c.id === id)
  }

  function reply(id, { text, by = 'Developer', kind = 'human' }) {
    const clean = String(text || '').trim()
    if (!clean) throw new Error('Reply text is required')
    const existing = materialize().find((c) => c.id === id)
    if (!existing) throw new Error(`Comment "${id}" not found`)
    appendEvent({ type: 'ReplyAdded', id, text: clean, by, kind })
    return materialize().find((c) => c.id === id)
  }

  function resolve(id, { status = 'resolved', reply: replyText, by = 'Developer', kind = 'human' } = {}) {
    const existing = materialize().find((c) => c.id === id)
    if (!existing) throw new Error(`Comment "${id}" not found`)
    appendEvent({ type: 'CommentResolved', id, status, reply: replyText || null, by, kind })
    return materialize().find((c) => c.id === id)
  }

  function reopen(id, { by = 'Developer' } = {}) {
    const existing = materialize().find((c) => c.id === id)
    if (!existing) throw new Error(`Comment "${id}" not found`)
    appendEvent({ type: 'CommentReopened', id, by })
    return materialize().find((c) => c.id === id)
  }

  function claim(ids, { by = 'agent', ttlMs = 300_000 } = {}) {
    const until = new Date(Date.now() + ttlMs).toISOString()
    const claimed = []
    for (const id of ids) {
      const existing = materialize().find((c) => c.id === id)
      if (!existing) continue
      appendEvent({ type: 'CommentClaimed', id, by, until })
      claimed.push(id)
    }
    return { claimed, until }
  }

  function remove(id) {
    const existing = materialize().find((c) => c.id === id)
    if (!existing) throw new Error(`Comment "${id}" not found`)
    appendEvent({ type: 'CommentDeleted', id })
    return { ok: true, id }
  }

  function getCursor(agentId) {
    return Number(cursors[agentId] || 0)
  }

  function advanceCursor(agentId, seq) {
    cursors[agentId] = Math.max(getCursor(agentId), Number(seq || 0))
    saveCursors()
    return cursors[agentId]
  }

  function waitForChanges(since, timeoutMs = 25_000) {
    if (headSeq() > since) return Promise.resolve({ changed: true, cursor: headSeq() })
    return new Promise((resolvePromise) => {
      const clamped = Math.max(1000, Math.min(60_000, Number(timeoutMs) || 25_000))
      const entry = {
        since,
        resolve: () => resolvePromise({ changed: true, cursor: headSeq() }),
        timer: null,
      }
      entry.timer = setTimeout(() => {
        waiters.delete(entry)
        resolvePromise({ changed: false, cursor: headSeq() })
      }, clamped)
      waiters.add(entry)
    })
  }

  function subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  /** Human & agent readable description of a comment's Match anchor (d3signer style). */
  function describe(c) {
    const target = c.fragmentId
      ? `fragment "${c.fragmentId}" (screen "${c.screenId}"${c.part ? `, part "${c.part}"` : ''})`
      : `screen "${c.screenId}"${c.part ? ` [part: ${c.part}]` : ''}${c.caseName ? ` (case: ${c.caseName})` : ''}`
    const viewBits = c.view
      ? [c.view.platform, c.view.theme, c.view.locale, c.view.width ? `${c.view.width}px` : null, c.view.big ? 'big-text' : null]
          .filter(Boolean)
          .join(' · ')
      : ''
    const pct = (n) => `${Math.round(n * 100)}%`
    let where = ''
    if (c.node?.matchId || c.node?.matchSrc || c.node?.action) {
      const parts = [
        c.node.matchId ? `id="${c.node.matchId}"` : null,
        c.node.action ? `action="${c.node.action}"` : null,
        c.node.matchSrc ? `src="${c.node.matchSrc}"` : null,
        c.node.text ? `"${c.node.text.slice(0, 60)}"` : null,
      ].filter(Boolean)
      where = ` · node(${parts.join(', ')})`
    } else if (c.shape?.kind === 'box') {
      where = ` · box at ${pct(c.shape.x)}, ${pct(c.shape.y)} (${pct(c.shape.w)} × ${pct(c.shape.h)})`
    } else if (c.shape?.kind === 'draw') {
      where = ` · freehand stroke (${c.shape.points?.length || 0} pts)`
    } else if (typeof c.x === 'number' && typeof c.y === 'number') {
      where = ` · pin at ${pct(c.x)}, ${pct(c.y)}`
    }
    return `#${c.number} [${c.status}] on ${target}${viewBits ? ` (${viewBits})` : ''}${where}: ${c.text}`
  }

  return {
    headSeq,
    list,
    add,
    reply,
    resolve,
    reopen,
    claim,
    remove,
    getCursor,
    advanceCursor,
    waitForChanges,
    subscribe,
    describe,
  }
}
