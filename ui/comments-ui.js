// Studio / d3signer-style commenting engine for MatchCanvas:
// - Modes: comment (click pin / drag box), draw (freehand ink), pick (semantic Match DOM element)
// - Floating composer with localStorage draft persistence
// - Right-hand Comments drawer with thread replies, resolve/reopen, and click-to-focus

const SVG_NS = 'http://www.w3.org/2000/svg'
const DRAFT_KEY = 'match-canvas:composer-draft'

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

export function createCommentsController({
  getTool,
  getViewContext,
  getArtboardMeta,
  onFocusComment,
  onStatus,
}) {
  let comments = []
  let filter = 'open'
  let activeCommentId = null
  let pendingAnchor = null
  let drawing = null
  let pickTarget = null

  const composer = document.getElementById('composer')
  const composerTarget = document.getElementById('composer-target')
  const composerInput = document.getElementById('composer-input')
  const composerSubmit = document.getElementById('composer-submit')
  const composerCancel = document.getElementById('composer-cancel')
  const commentsList = document.getElementById('comments-list')
  const drawerCount = document.getElementById('drawer-count')
  const openCountBadge = document.getElementById('open-comment-count')
  const pickHighlight = document.getElementById('pick-highlight')
  const pickLabel = document.getElementById('pick-label')

  const overlaysByArtboard = new Map()

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'content-type': 'application/json' },
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    return data
  }

  async function refresh() {
    const data = await api('/api/comments?status=all')
    comments = data.comments || []
    renderAllOverlays()
    renderDrawer()
  }

  function registerOverlay(artboardId, overlayEl, canvasEl) {
    overlaysByArtboard.set(artboardId, { overlayEl, canvasEl })
    bindOverlayPointerEvents(artboardId, overlayEl, canvasEl)
    renderOverlay(artboardId)
  }

  function unregisterOverlay(artboardId) {
    overlaysByArtboard.delete(artboardId)
  }

  function bindOverlayPointerEvents(artboardId, overlayEl, canvasEl) {
    if (overlayEl.dataset.bound) return
    overlayEl.dataset.bound = '1'

    overlayEl.addEventListener('pointerdown', (ev) => {
      const tool = getTool()
      if ((tool !== 'comment' && tool !== 'draw') || ev.button !== 0) return
      if (ev.target.closest('.mc-pin')) return
      ev.preventDefault()
      ev.stopPropagation()
      overlayEl.setPointerCapture(ev.pointerId)

      const rect = canvasEl.getBoundingClientRect()
      const x = (ev.clientX - rect.left) / rect.width
      const y = (ev.clientY - rect.top) / rect.height

      const svg = overlayEl.querySelector('.mc-comment-svg')
      drawing = {
        artboardId,
        tool,
        rect,
        svg,
        points: [[x, y]],
        preview: null,
        startClient: { x: ev.clientX, y: ev.clientY },
      }
    })

    overlayEl.addEventListener('pointermove', (ev) => {
      if (!drawing || drawing.artboardId !== artboardId) return
      ev.stopPropagation()
      const { rect, svg, points, tool } = drawing
      const x = (ev.clientX - rect.left) / rect.width
      const y = (ev.clientY - rect.top) / rect.height

      if (tool === 'draw') {
        const prev = points[points.length - 1]
        if (Math.hypot((x - prev[0]) * rect.width, (y - prev[1]) * rect.height) < 3) return
        points.push([x, y])
        drawing.preview?.remove()
        const poly = svgEl('polyline', {
          class: 'mc-mark-ink',
          points: points.map(([px, py]) => `${px * 100}% ${py * 100}%`).join(' '),
        })
        // SVG polyline needs numeric viewBox coordinates (0..1000)
        poly.setAttribute('points', points.map(([px, py]) => `${(px * 1000).toFixed(1)},${(py * 1000).toFixed(1)}`).join(' '))
        svg.appendChild(poly)
        drawing.preview = poly
      } else {
        const dx = Math.abs(ev.clientX - drawing.startClient.x)
        const dy = Math.abs(ev.clientY - drawing.startClient.y)
        if (dx < 5 && dy < 5) return
        points[1] = [x, y]
        const bx = Math.min(points[0][0], x)
        const by = Math.min(points[0][1], y)
        const bw = Math.abs(x - points[0][0])
        const bh = Math.abs(y - points[0][1])
        drawing.preview?.remove()
        const box = svgEl('rect', {
          class: 'mc-mark-box',
          x: (bx * 1000).toFixed(1),
          y: (by * 1000).toFixed(1),
          width: (bw * 1000).toFixed(1),
          height: (bh * 1000).toFixed(1),
        })
        svg.appendChild(box)
        drawing.preview = box
      }
    })

    overlayEl.addEventListener('pointerup', (ev) => {
      if (!drawing || drawing.artboardId !== artboardId) return
      ev.stopPropagation()
      const d = drawing
      drawing = null
      const meta = getArtboardMeta(artboardId)
      if (!meta) {
        d.preview?.remove()
        return
      }

      const [x0, y0] = d.points[0]
      let anchor = {
        artboardId,
        screenId: meta.screenId,
        caseName: meta.caseName || '',
        part: meta.part || '',
        fragmentId: meta.fragmentId || '',
        version: meta.sha256 || '',
        view: getViewContext(artboardId),
        x: x0,
        y: y0,
        shape: null,
        node: null,
      }

      if (d.tool === 'draw' && d.points.length >= 2) {
        anchor.shape = { kind: 'draw', points: d.points.map(([px, py]) => [Number(px.toFixed(4)), Number(py.toFixed(4))]) }
      } else if (d.tool === 'comment' && d.points.length >= 2) {
        const [x1, y1] = d.points[1]
        const bx = Math.min(x0, x1)
        const by = Math.min(y0, y1)
        anchor.x = bx
        anchor.y = by
        anchor.shape = {
          kind: 'box',
          x: Number(bx.toFixed(4)),
          y: Number(by.toFixed(4)),
          w: Number(Math.abs(x1 - x0).toFixed(4)),
          h: Number(Math.abs(y1 - y0).toFixed(4)),
        }
      }

      openComposer(anchor, { x: ev.clientX, y: ev.clientY }, d.preview)
    })
  }

  // ── Semantic Match Element Pick (E tool) ────────────────────────────────
  function extractMatchNodeInfo(el) {
    const target = el.closest('[data-match-id], [title^="action:"], [title^="tap:"], .m-card, .m-btn, .m-stat, .m-lead, .m-tabs, .m-choice, .m-input-group, .m-chip, .m-text')
    if (!target || !target.closest('.match-root')) return null
    const title = target.getAttribute('title') || ''
    const actionMatch = title.match(/^(?:action|tap):\s*([^\s(]+)/)
    return {
      el: target,
      matchId: target.dataset.matchId || '',
      matchSrc: target.dataset.matchSrc || '',
      action: actionMatch ? actionMatch[1] : '',
      tag: target.tagName.toLowerCase(),
      text: (target.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 90),
    }
  }

  document.addEventListener('pointermove', (ev) => {
    if (getTool() !== 'pick') {
      pickHighlight.hidden = true
      pickTarget = null
      return
    }
    const artboardEl = ev.target?.closest?.('.mc-artboard')
    if (!artboardEl) {
      pickHighlight.hidden = true
      pickTarget = null
      return
    }
    const info = extractMatchNodeInfo(ev.target)
    if (!info) {
      pickHighlight.hidden = true
      pickTarget = null
      return
    }
    pickTarget = { artboardId: artboardEl.dataset.artboardId, canvasEl: artboardEl.querySelector('.mc-artboard-canvas'), info }
    const r = info.el.getBoundingClientRect()
    Object.assign(pickHighlight.style, {
      left: `${r.left}px`,
      top: `${r.top}px`,
      width: `${r.width}px`,
      height: `${r.height}px`,
    })
    pickLabel.textContent = info.matchId
      ? `#${info.matchId}`
      : info.action
        ? `action:${info.action}`
        : info.el.className.split(' ').find((c) => c.startsWith('m-')) || info.tag
    pickHighlight.hidden = false
  })

  document.addEventListener('click', (ev) => {
    if (getTool() !== 'pick' || !pickTarget) return
    if (ev.target.closest('.mc-pill, .mc-drawer, .mc-composer')) return
    ev.preventDefault()
    ev.stopPropagation()

    const { artboardId, canvasEl, info } = pickTarget
    const meta = getArtboardMeta(artboardId)
    if (!meta || !canvasEl) return

    const cr = canvasEl.getBoundingClientRect()
    const nr = info.el.getBoundingClientRect()
    const bx = (nr.left - cr.left) / cr.width
    const by = (nr.top - cr.top) / cr.height
    const bw = nr.width / cr.width
    const bh = nr.height / cr.height

    const anchor = {
      artboardId,
      screenId: meta.screenId,
      caseName: meta.caseName || '',
      part: meta.part || '',
      fragmentId: meta.fragmentId || '',
      version: meta.sha256 || '',
      view: getViewContext(artboardId),
      x: Number(bx.toFixed(4)),
      y: Number(by.toFixed(4)),
      shape: {
        kind: 'box',
        x: Number(bx.toFixed(4)),
        y: Number(by.toFixed(4)),
        w: Number(bw.toFixed(4)),
        h: Number(bh.toFixed(4)),
      },
      node: {
        matchId: info.matchId || undefined,
        matchSrc: info.matchSrc || undefined,
        action: info.action || undefined,
        tag: info.tag,
        text: info.text,
      },
    }
    pickHighlight.hidden = true
    openComposer(anchor, { x: ev.clientX, y: ev.clientY }, null)
  }, true)

  // ── Composer ────────────────────────────────────────────────────────────
  function openComposer(anchor, clientPos, previewEl) {
    closeComposer(false)
    pendingAnchor = { anchor, previewEl }
    const label = anchor.fragmentId
      ? `${anchor.fragmentId}${anchor.node?.matchId ? ` · #${anchor.node.matchId}` : ''}`
      : `${anchor.screenId}${anchor.caseName ? `/${anchor.caseName}` : ''}${anchor.node?.matchId ? ` · #${anchor.node.matchId}` : ''}`
    composerTarget.textContent = label
    composerInput.value = ''

    const left = Math.max(16, Math.min(clientPos.x + 12, window.innerWidth - 330))
    const top = Math.max(64, Math.min(clientPos.y + 12, window.innerHeight - 210))
    composer.style.left = `${left}px`
    composer.style.top = `${top}px`
    composer.hidden = false
    composerInput.focus()
  }

  function closeComposer(clearDraft = true) {
    if (pendingAnchor?.previewEl) pendingAnchor.previewEl.remove()
    pendingAnchor = null
    composer.hidden = true
    if (clearDraft) localStorage.removeItem(DRAFT_KEY)
  }

  async function submitComposer() {
    if (!pendingAnchor) return
    const text = composerInput.value.trim()
    if (!text) return
    composerSubmit.disabled = true
    try {
      const created = await api('/api/comments', {
        method: 'POST',
        body: { ...pendingAnchor.anchor, text, by: 'Developer' },
      })
      activeCommentId = created.id
      closeComposer(true)
      await refresh()
      onStatus?.(`Added comment #${created.number}`)
    } catch (e) {
      onStatus?.(`Comment failed: ${e.message}`, 'error')
    } finally {
      composerSubmit.disabled = false
    }
  }

  composerSubmit.onclick = submitComposer
  composerCancel.onclick = () => closeComposer(true)
  composerInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      closeComposer(true)
    } else if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault()
      submitComposer()
    }
  })

  // ── Render Marks on Artboard Overlays ───────────────────────────────────
  function renderOverlay(artboardId) {
    const entry = overlaysByArtboard.get(artboardId)
    if (!entry) return
    const { overlayEl } = entry
    const svg = overlayEl.querySelector('.mc-comment-svg')
    const pinsHost = overlayEl.querySelector('.mc-comment-pins')
    svg.replaceChildren()
    pinsHost.replaceChildren()

    const visible = comments.filter((c) => {
      if (c.artboardId !== artboardId) return false
      if (filter === 'open') return c.status === 'open'
      if (filter === 'resolved') return c.status !== 'open'
      return true
    })

    for (const c of visible) {
      const cls = c.status === 'open' ? '' : 'resolved'
      if (c.shape?.kind === 'box') {
        svg.appendChild(svgEl('rect', {
          class: `mc-mark-box ${cls}`,
          x: (c.shape.x * 1000).toFixed(1),
          y: (c.shape.y * 1000).toFixed(1),
          width: (c.shape.w * 1000).toFixed(1),
          height: (c.shape.h * 1000).toFixed(1),
        }))
      } else if (c.shape?.kind === 'draw' && Array.isArray(c.shape.points)) {
        svg.appendChild(svgEl('polyline', {
          class: `mc-mark-ink ${cls}`,
          points: c.shape.points.map(([px, py]) => `${(px * 1000).toFixed(1)},${(py * 1000).toFixed(1)}`).join(' '),
        }))
      }

      if (typeof c.x === 'number' && typeof c.y === 'number') {
        const pin = document.createElement('button')
        pin.type = 'button'
        pin.className = `mc-pin ${cls}${c.id === activeCommentId ? ' active' : ''}`
        pin.style.left = `${(c.x * 100).toFixed(2)}%`
        pin.style.top = `${(c.y * 100).toFixed(2)}%`
        pin.textContent = String(c.number)
        pin.title = `#${c.number}: ${c.text}`
        pin.onclick = (ev) => {
          ev.stopPropagation()
          activeCommentId = c.id
          renderAllOverlays()
          renderDrawer()
          onFocusComment?.(c)
        }
        pinsHost.appendChild(pin)
      }
    }
  }

  function renderAllOverlays() {
    for (const id of overlaysByArtboard.keys()) renderOverlay(id)
  }

  // ── Render Comments Drawer ──────────────────────────────────────────────
  function renderDrawer() {
    const openTotal = comments.filter((c) => c.status === 'open').length
    openCountBadge.textContent = String(openTotal)
    drawerCount.textContent = String(openTotal)

    const items = comments.filter((c) => {
      if (filter === 'open') return c.status === 'open'
      if (filter === 'resolved') return c.status !== 'open'
      return true
    })

    commentsList.replaceChildren()
    if (!items.length) {
      const empty = document.createElement('div')
      empty.className = 'mc-empty'
      empty.textContent = filter === 'open'
        ? 'No open comments. Press C to pin, D to draw, or E to pick a Match element.'
        : 'No comments in this view.'
      commentsList.appendChild(empty)
      return
    }

    for (const c of [...items].reverse()) {
      const card = document.createElement('div')
      card.className = `mc-c-card${c.status !== 'open' ? ' resolved' : ''}${c.id === activeCommentId ? ' active' : ''}`
      card.onclick = () => {
        activeCommentId = c.id
        renderAllOverlays()
        renderDrawer()
        onFocusComment?.(c)
      }

      const top = document.createElement('div')
      top.className = 'mc-c-top'
      const num = document.createElement('span')
      num.className = 'mc-c-num'
      num.textContent = String(c.number)
      const target = document.createElement('span')
      target.className = 'mc-c-target'
      target.textContent = c.fragmentId || `${c.screenId}${c.caseName ? ` · ${c.caseName}` : ''}`
      top.append(num, target)

      const body = document.createElement('div')
      body.className = 'mc-c-body'
      body.textContent = c.text

      const meta = document.createElement('div')
      meta.className = 'mc-c-meta'
      if (c.node?.matchId || c.node?.action) {
        const tag = document.createElement('span')
        tag.className = 'mc-c-node'
        tag.textContent = c.node.matchId ? `#${c.node.matchId}` : `action:${c.node.action}`
        meta.appendChild(tag)
      }
      if (c.view?.platform) {
        const v = document.createElement('span')
        v.textContent = `${c.view.platform} · ${c.view.theme} · ${c.view.locale}`
        meta.appendChild(v)
      }

      card.append(top, body, meta)

      if (c.replies?.length) {
        const repBox = document.createElement('div')
        repBox.className = 'mc-c-replies'
        for (const r of c.replies) {
          const row = document.createElement('div')
          row.className = 'mc-c-reply'
          const who = document.createElement('strong')
          who.textContent = r.by
          row.append(who, document.createTextNode(r.text))
          repBox.appendChild(row)
        }
        card.appendChild(repBox)
      }

      const actions = document.createElement('div')
      actions.className = 'mc-c-actions'
      actions.onclick = (e) => e.stopPropagation()

      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = 'mc-mini-btn'
      toggleBtn.textContent = c.status === 'open' ? 'Resolve' : 'Reopen'
      toggleBtn.onclick = async () => {
        await api(`/api/comments/${c.id}/${c.status === 'open' ? 'resolve' : 'reopen'}`, { method: 'POST', body: {} })
        await refresh()
      }

      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'mc-mini-btn mc-muted'
      delBtn.textContent = 'Delete'
      delBtn.onclick = async () => {
        await api(`/api/comments/${c.id}`, { method: 'DELETE' })
        await refresh()
      }

      actions.append(toggleBtn, delBtn)
      card.appendChild(actions)

      const form = document.createElement('form')
      form.className = 'mc-c-reply-form'
      form.onclick = (e) => e.stopPropagation()
      const inp = document.createElement('input')
      inp.placeholder = 'Reply…'
      const send = document.createElement('button')
      send.type = 'submit'
      send.className = 'mc-mini-btn'
      send.textContent = 'Send'
      form.onsubmit = async (ev) => {
        ev.preventDefault()
        if (!inp.value.trim()) return
        await api(`/api/comments/${c.id}/reply`, { method: 'POST', body: { text: inp.value.trim(), by: 'Developer' } })
        inp.value = ''
        await refresh()
      }
      form.append(inp, send)
      card.appendChild(form)

      commentsList.appendChild(card)
    }
  }

  for (const btn of document.querySelectorAll('[data-cfilter]')) {
    btn.onclick = () => {
      filter = btn.dataset.cfilter
      document.querySelectorAll('[data-cfilter]').forEach((b) => b.classList.toggle('active', b === btn))
      renderAllOverlays()
      renderDrawer()
    }
  }

  document.getElementById('btn-copy-mcp').onclick = () => {
    const open = comments.filter((c) => c.status === 'open')
    const lines = open.map((c) => {
      const target = c.fragmentId ? `fragment ${c.fragmentId} (${c.screenId})` : `${c.screenId}/${c.caseName}`
      const node = c.node?.matchId ? ` [node #${c.node.matchId}]` : c.node?.action ? ` [action ${c.node.action}]` : ''
      return `- #${c.number} on ${target}${node}: ${c.text}`
    })
    navigator.clipboard?.writeText(lines.join('\n') || 'No open comments.')
    onStatus?.(`Copied ${open.length} open comment(s) to clipboard`)
  }

  return {
    refresh,
    registerOverlay,
    unregisterOverlay,
    isComposing: () => !composer.hidden,
  }
}
