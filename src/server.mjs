#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadProject } from './project.mjs'
import { createCommentStore } from './comments.mjs'
import { createPictures } from './pictures.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const appRoot = path.resolve(here, '..')
const uiDir = path.join(appRoot, 'ui')

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.PORT || 4190),
    project: process.env.MATCH_PROJECT || path.resolve(appRoot, '..', 'onlyTrails'),
    host: process.env.HOST || '127.0.0.1',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if ((a === '--project' || a === '-p') && argv[i + 1]) opts.project = argv[++i]
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i])
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i]
  }
  return opts
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
}

const opts = parseArgs(process.argv.slice(2))
const project = loadProject(opts.project)
const commentStore = createCommentStore(path.join(project.projectRoot, '.match-canvas'))
const pictures = createPictures({
  dir: path.join(project.projectRoot, '.match-canvas', 'pictures'),
  project: project.projectRoot,
  url: `http://${opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host}:${opts.port}`,
  currentVersion: (screenId) => project.buildWorkspaceIndex().screens.find((s) => s.id === screenId)?.sha256 ?? null,
})

/** Comments as MCP content: each one's text and file path, then its picture (the newest 8 at most). */
async function commentContent(items, withPictures) {
  if (!withPictures) return items.map((c) => ({ type: 'text', text: commentStore.describe(c) }))
  const shown = new Set(items.slice(-8).map((c) => c.id))
  const parts = await Promise.all(items.map(async (c) => {
    const text = commentStore.describe(c)
    if (!shown.has(c.id)) return [{ type: 'text', text: `${text}\n  picture: call comment_picture with id ${c.id}` }]
    return [{ type: 'text', text }, ...await pictureContent(c)]
  }))
  return parts.flat()
}

async function pictureContent(c) {
  try {
    const { file, later } = await pictures.get(c)
    return [
      { type: 'text', text: `  picture: ${file}${later ? ' (taken after the design changed; the mark is where the reviewer drew it)' : ''}` },
      { type: 'image', mimeType: 'image/png', data: fs.readFileSync(file).toString('base64') },
    ]
  } catch (e) {
    return [{ type: 'text', text: `  picture unavailable: ${String(e.message || e).split('\n')[0]}` }]
  }
}

let handleSFSymbolRequest = null
const sfModuleCandidates = [
  ...(project.matchRoot ? [path.join(project.matchRoot, 'packages', 'dev', 'sf-symbols', 'sf-symbols.mjs')] : []),
  path.resolve(project.webRendererDir, '..', 'sf-symbols', 'sf-symbols.mjs'),
]
for (const candidate of sfModuleCandidates) {
  if (!fs.existsSync(candidate)) continue
  try {
    const mod = await import('file://' + candidate)
    handleSFSymbolRequest = mod.handleSFSymbolRequest
    break
  } catch (e) {
    console.warn(`SF Symbols helper failed to load: ${e.message || e}`)
  }
}

const sseClients = new Set()
function broadcast(ev) {
  const payload = `data: ${JSON.stringify(ev)}\n\n`
  for (const res of sseClients) {
    try {
      res.write(payload)
    } catch {
      sseClients.delete(res)
    }
  }
}

commentStore.subscribe((ev) => {
  broadcast({ type: 'comment', event: ev, cursor: commentStore.headSeq() })
})

// ── File watchers for instant hot-reload ──────────────────────────────────
function debounce(ms, fn) {
  let timer = null
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), ms)
  }
}

function watchDir(dir, fn) {
  if (!dir || !fs.existsSync(dir)) return
  try {
    fs.watch(dir, { recursive: true }, (_, file) => file && fn(String(file)))
  } catch {
    // Non-recursive fallback ignored
  }
}

let rebuilding = false
const triggerJsxRebuild = debounce(120, (changedFile) => {
  if (rebuilding) return
  rebuilding = true
  broadcast({ type: 'building', file: changedFile })
  const res = project.rebuildBundles()
  rebuilding = false
  broadcast({ type: 'bundles_rebuilt', ...res, file: changedFile })
})

watchDir(project.screensDir, (f) => {
  if (/\.(tsx?|mjs)$/.test(f)) triggerJsxRebuild(f)
})
watchDir(project.fixturesDir, debounce(80, (f) => {
  if (f.endsWith('.json')) broadcast({ type: 'fixture', screenId: f.replace(/\.json$/, '') })
}))
if (project.catalogPath) {
  watchDir(path.dirname(project.catalogPath), debounce(120, (f) => {
    if (f.endsWith('.json')) broadcast({ type: 'catalog', file: f })
  }))
}
watchDir(uiDir, debounce(80, (f) => {
  broadcast({ type: 'ui', file: f })
}))
watchDir(project.webRendererDir, debounce(80, (f) => {
  broadcast({ type: 'ui', file: f })
}))

// ── Helpers ───────────────────────────────────────────────────────────────
function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const raw = await readBody(req)
  return raw ? JSON.parse(raw) : {}
}

let nativeOutRoot = path.join(project.projectRoot, '.match-dev', 'out')
let apksimDefaultChecked = false

async function loadMatchDev() {
  if (!apksimDefaultChecked) {
    apksimDefaultChecked = true
    if (!process.env.MATCH_ANDROID_ENGINE && !process.env.MATCH_DEV_ANDROID_RUNNER) {
      if (spawnSync('which', ['apksim'], { encoding: 'utf8' }).status === 0) {
        process.env.MATCH_ANDROID_ENGINE = 'apksim'
      }
    }
  }
  const candidates = [
    ...(process.env.MATCH_ROOT ? [path.join(process.env.MATCH_ROOT, 'packages', 'dev', 'match-dev.mjs')] : []),
    path.resolve(project.webRendererDir, '..', 'match-dev.mjs'),
  ]
  const devEntry = candidates.find((p) => fs.existsSync(p))
  if (!devEntry) throw new Error('match-dev.mjs native render harness not found in this project')
  const prevCwd = process.cwd()
  try {
    process.chdir(project.projectRoot)
    const mod = await import('file://' + devEntry)
    nativeOutRoot = path.join(mod.work, 'out')
    return mod
  } finally {
    process.chdir(prevCwd)
  }
}

async function runNativeRender(items, renderOpts, lanes = ['ios', 'android']) {
  const mod = await loadMatchDev()
  const prevCwd = process.cwd()
  try {
    process.chdir(project.projectRoot)
    return await mod.render(items, renderOpts, lanes)
  } finally {
    process.chdir(prevCwd)
  }
}

// ── Studio-Kit compatible MCP JSON-RPC handler (/mcp) ─────────────────────
const MCP_TOOLS = [
  {
    name: 'list_screens',
    description: 'List all Match JSX screens, multi-part fragments, and named component fragments in the active project.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_comments',
    description: 'List review comments pinned on Match Canvas artboards (with exact screenId, caseName, view settings, node id/source, and coordinates). Each comes with a picture of the screen showing the reviewer\'s drawing and comment.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'resolved', 'all'], default: 'open' },
        screenId: { type: 'string' },
        since: { type: 'number' },
        pictures: { type: 'boolean', default: true, description: 'Include the picture of each comment' },
      },
    },
  },
  {
    name: 'comment_picture',
    description: 'One comment\'s picture: its screen as the reviewer saw it, with their drawing and comment.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'wait_for_comments',
    description: 'Long-poll until new or updated review comments arrive after the given cursor. Each comes with its picture.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Cursor sequence number from previous call' },
        timeoutMs: { type: 'number', default: 25000 },
        pictures: { type: 'boolean', default: true },
        agentId: { type: 'string', default: 'default-agent' },
      },
    },
  },
  {
    name: 'claim_comments',
    description: 'Claim one or more open comments with a lease so other agents do not duplicate work.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        by: { type: 'string', default: 'agent' },
      },
      required: ['ids'],
    },
  },
  {
    name: 'reply_comment',
    description: 'Reply to a pinned review comment thread.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        text: { type: 'string' },
        by: { type: 'string', default: 'Agent' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'resolve_comment',
    description: 'Mark a review comment as resolved (or wontfix) with an optional closing reply.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['resolved', 'wontfix'], default: 'resolved' },
        reply: { type: 'string' },
        by: { type: 'string', default: 'Agent' },
      },
      required: ['id'],
    },
  },
  {
    name: 'add_comment',
    description: 'Post a new comment anchored to a Match screen or fragment.',
    inputSchema: {
      type: 'object',
      properties: {
        screenId: { type: 'string' },
        caseName: { type: 'string' },
        part: { type: 'string' },
        fragmentId: { type: 'string' },
        text: { type: 'string' },
        by: { type: 'string', default: 'Agent' },
      },
      required: ['screenId', 'text'],
    },
  },
  {
    name: 'render_android',
    description: 'Render one or all fixture cases of a Match screen using the native Android Views engine (powered by apksim when installed). Returns PNG file paths and layout/i18n/clip audit issues for agent inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        screenId: { type: 'string', description: 'Match screen ID (e.g. auth, explore_list, activity_detail)' },
        caseName: { type: 'string', description: 'Fixture case name, or "*" for all cases (defaults to first case)' },
        dark: { type: 'boolean', default: true },
        big: { type: 'boolean', default: false },
        locale: { type: 'string', default: 'en' },
        width: { type: 'number', default: 390 },
      },
      required: ['screenId'],
    },
  },
]

async function handleMcp(req, res) {
  let msg
  try {
    msg = await readJsonBody(req)
  } catch (e) {
    return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(e.message) } })
  }
  const { id = null, method, params = {} } = msg
  const ok = (result) => sendJson(res, 200, { jsonrpc: '2.0', id, result })
  const err = (code, message) => sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message } })

  if (method === 'initialize') {
    return ok({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'match-canvas', version: '0.1.0' },
    })
  }
  if (method === 'notifications/initialized') {
    res.writeHead(204)
    return res.end()
  }
  if (method === 'tools/list') {
    return ok({ tools: MCP_TOOLS })
  }
  if (method === 'tools/call') {
    const name = params.name
    const args = params.arguments || {}
    try {
      let textOut = ''
      let content = null
      if (name === 'list_screens') {
        const idx = project.buildWorkspaceIndex()
        const lines = [
          `Project: ${idx.project.name} (${idx.project.screenCount} screens, ${idx.project.fragmentCount} fragments, ${idx.project.totalCases} fixture cases)`,
          '',
          'Screens:',
          ...idx.screens.map((s) => `- ${s.id} (${s.cases.length} cases${s.parts.length ? `, parts: ${s.parts.join(', ')}` : ''}) → ${s.sourceFile}`),
          '',
          'Fragments:',
          ...idx.fragments.map((f) => `- ${f.id} (${f.subtitle || f.screenId})`),
        ]
        textOut = lines.join('\n')
      } else if (name === 'list_comments') {
        const items = commentStore.list({
          status: args.status || 'open',
          screenId: args.screenId,
          since: typeof args.since === 'number' ? args.since : undefined,
        })
        const cursor = commentStore.headSeq()
        content = items.length
          ? [{ type: 'text', text: `Cursor: ${cursor}` }, ...await commentContent(items, args.pictures !== false)]
          : [{ type: 'text', text: `Cursor: ${cursor}\nNo matching comments.` }]
      } else if (name === 'comment_picture') {
        const c = commentStore.list().find((x) => x.id === args.id)
        if (!c) throw new Error(`Comment "${args.id}" not found`)
        content = [{ type: 'text', text: commentStore.describe(c) }, ...await pictureContent(c)]
      } else if (name === 'wait_for_comments') {
        const agentId = args.agentId || 'default-agent'
        const since = typeof args.since === 'number' ? args.since : commentStore.getCursor(agentId)
        const waited = await commentStore.waitForChanges(since, args.timeoutMs)
        const items = commentStore.list({ since })
        commentStore.advanceCursor(agentId, waited.cursor)
        content = items.length
          ? [{ type: 'text', text: `Cursor: ${waited.cursor}` }, ...await commentContent(items, args.pictures !== false)]
          : [{ type: 'text', text: `Cursor: ${waited.cursor}\nTimed out with no new comments.` }]
      } else if (name === 'claim_comments') {
        const claimed = commentStore.claim(args.ids || [], { by: args.by || 'agent' })
        textOut = JSON.stringify(claimed)
      } else if (name === 'reply_comment') {
        const updated = commentStore.reply(args.id, { text: args.text, by: args.by || 'Agent', kind: 'agent' })
        textOut = `Replied to #${updated.number} (${updated.id}).`
      } else if (name === 'resolve_comment') {
        const updated = commentStore.resolve(args.id, {
          status: args.status || 'resolved',
          reply: args.reply,
          by: args.by || 'Agent',
          kind: 'agent',
        })
        textOut = `Marked #${updated.number} (${updated.id}) as ${updated.status}.`
      } else if (name === 'add_comment') {
        const created = commentStore.add({ ...args, by: args.by || 'Agent' })
        textOut = `Added ${commentStore.describe(created)}`
      } else if (name === 'render_android') {
        const screenId = String(args.screenId || '').replace(/[^a-z0-9_-]/gi, '')
        const vecPath = path.join(project.projectRoot, 'Tests', 'match-ui-vectors', `${screenId}.json`)
        if (!fs.existsSync(vecPath)) {
          throw new Error(`No vector file found at ${vecPath}. Run \`node match/bin/match.mjs jsx\` / vector dump first.`)
        }
        const raw = JSON.parse(fs.readFileSync(vecPath, 'utf8'))
        const allCases = (raw.cases || []).filter((c) => c.screen && c.screen.v === 1)
        const selected = args.caseName === '*'
          ? allCases
          : args.caseName
            ? allCases.filter((c) => c.name === args.caseName)
            : allCases.slice(0, 1)
        if (!selected.length) {
          throw new Error(`No matching cases for ${screenId} (available: ${allCases.map((c) => c.name).join(', ')})`)
        }
        const items = selected.map((c) => ({ name: `${screenId}_${c.name}`, screenId, screen: c.screen }))
        const out = await runNativeRender(items, {
          width: Number(args.width || 390),
          dark: args.dark !== false,
          big: args.big === true,
          locale: String(args.locale || 'en'),
        }, ['android'])
        const a = out.android || {}
        if (a.error) throw new Error(a.error)
        const lines = [
          `Rendered ${items.length} Android case(s) for ${screenId} in ${a.ms ?? '?'} ms (engine: ${process.env.MATCH_ANDROID_ENGINE || 'default'})`,
          ...items.map((it, i) => {
            const file = a.files?.[i] || ''
            const urlPath = file ? '/api/native-out/' + path.relative(nativeOutRoot, file) : ''
            const iss = a.issues?.[file] || []
            return `- ${selected[i].name}: ${file}${urlPath ? ` (${urlPath})` : ''}${iss.length ? ` | issues: ${iss.join('; ')}` : ' | issues: none'}`
          }),
        ]
        textOut = lines.join('\n')
      } else {
        return err(-32601, `Unknown tool: ${name}`)
      }
      return ok({ content: content || [{ type: 'text', text: textOut }] })
    } catch (e) {
      return ok({ isError: true, content: [{ type: 'text', text: String(e.message || e) }] })
    }
  }
  return err(-32601, `Method not found: ${method}`)
}

// ── HTTP Server ───────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${opts.host}:${opts.port}`)
  const pathname = url.pathname

  try {
    if (pathname === '/mcp' && req.method === 'POST') {
      return await handleMcp(req, res)
    }

    if (handleSFSymbolRequest && pathname.startsWith('/__sf/')) {
      if (await handleSFSymbolRequest(req, res, url)) return
    }

    if (pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      sseClients.add(res)
      res.write(`data: ${JSON.stringify({ type: 'hello', cursor: commentStore.headSeq() })}\n\n`)
      return req.on('close', () => sseClients.delete(res))
    }

    if (pathname === '/api/state-context.js') {
      const file = path.join(project.projectRoot, 'match-canvas.context.mjs')
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' })
      return res.end(fs.existsSync(file) ? fs.readFileSync(file) : 'export {}')
    }
    if (pathname === '/api/workspace') {
      return sendJson(res, 200, project.buildWorkspaceIndex())
    }

    // The project's icon table (schema iconGlyphs: name → SF Symbol), as its native apps draw icons.
    if (pathname === '/api/icon-glyphs') {
      let glyphs = {}
      try {
        const g = JSON.parse(fs.readFileSync(project.schemaPath, 'utf8')).iconGlyphs || []
        glyphs = Object.fromEntries(g.filter((x) => x.name && x.sf).map((x) => [x.name, x.sf]))
      } catch {}
      return sendJson(res, 200, glyphs)
    }

    if (pathname === '/api/catalog') {
      return sendJson(res, 200, project.readCatalog())
    }

    if (pathname === '/api/locales') {
      return sendJson(res, 200, project.readLocales())
    }

    if (pathname === '/api/emergency-numbers') {
      const raw = project.readEmergencyNumbers()
      if (!raw) return sendJson(res, 404, { error: 'Not found' })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(raw)
    }

    const bundleMatch = pathname.match(/^\/api\/bundle\/([a-z0-9_-]+)\.js$/)
    if (bundleMatch) {
      const code = project.readBundle(bundleMatch[1])
      if (code === null) return sendJson(res, 404, { error: `Bundle not found: ${bundleMatch[1]}` })
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(code)
    }

    const fixtureMatch = pathname.match(/^\/api\/fixture\/([a-z0-9_-]+)$/)
    if (fixtureMatch) {
      if (req.method === 'PUT') {
        const body = await readBody(req)
        JSON.parse(body) // validate JSON
        project.writeFixture(fixtureMatch[1], body)
        return sendJson(res, 200, { ok: true })
      }
      return sendJson(res, 200, project.readFixture(fixtureMatch[1]))
    }

    if (pathname === '/api/fonts') {
      const dir = path.join(project.projectRoot, 'build', 'canvas', 'fonts')
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.(ttf|otf)$/i.test(f)).sort() : []
      return sendJson(res, 200, { files })
    }

    if (pathname.startsWith('/api/fonts/')) {
      const name = path.basename(decodeURIComponent(pathname.slice('/api/fonts/'.length)))
      if (!/\.(ttf|otf)$/i.test(name)) return sendJson(res, 404, { error: 'Font not found' })
      const file = path.join(project.projectRoot, 'build', 'canvas', 'fonts', name)
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' })
        return res.end(fs.readFileSync(file))
      }
      return sendJson(res, 404, { error: 'Font not found' })
    }

    if (pathname === '/api/rebuild' && req.method === 'POST') {
      const result = project.rebuildBundles()
      broadcast({ type: 'bundles_rebuilt', ...result })
      return sendJson(res, result.ok ? 200 : 500, result)
    }

    // ── Fast Mac Catalyst SwiftUI Renderer (match/packages/ios/MatchUI) ──
    if (pathname === '/api/catalyst-render' && req.method === 'POST') {
      const catalystEntry = path.resolve(project.webRendererDir, '../ios-catalyst/runner.mjs')
      if (!fs.existsSync(catalystEntry)) {
        return sendJson(res, 501, { error: 'match/packages/dev/ios-catalyst/runner.mjs not found' })
      }
      const mod = await import('file://' + catalystEntry)
      const { items, opts: renderOpts } = await readJsonBody(req)
      const out = await mod.renderSwiftUI(items || [], {
        width: renderOpts?.width ?? 390,
        dark: renderOpts?.dark ?? true,
        minHeight: renderOpts?.minHeight,
      })
      return sendJson(res, 200, {
        ios: {
          ms: out.ms,
          built: out.built,
          files: (out.files || []).map((f) => '/api/catalyst-out/' + encodeURIComponent(f)),
        },
      })
    }

    if (pathname.startsWith('/api/catalyst-out/')) {
      const catalystEntry = path.resolve(project.webRendererDir, '../ios-catalyst/runner.mjs')
      if (!fs.existsSync(catalystEntry)) return sendJson(res, 404, { error: 'Not found' })
      const mod = await import('file://' + catalystEntry)
      const name = path.basename(decodeURIComponent(pathname.slice('/api/catalyst-out/'.length)))
      const outFile = path.join(mod.catalystOutDir(), name)
      if (fs.existsSync(outFile) && fs.statSync(outFile).isFile()) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        return res.end(fs.readFileSync(outFile))
      }
      return sendJson(res, 404, { error: 'Catalyst render image not found' })
    }

    // ── On-demand Native iOS / Android PNG Parity Peek ──────────────────
    if (pathname === '/api/native-render' && req.method === 'POST') {
      const { items, opts: renderOpts, lanes } = await readJsonBody(req)
      const out = await runNativeRender(items, renderOpts, lanes || ['ios', 'android'])
      for (const r of Object.values(out)) {
        r.files = (r.files || []).map((f) => '/api/native-out/' + path.relative(nativeOutRoot, f))
      }
      return sendJson(res, 200, out)
    }

    if (pathname.startsWith('/api/native-out/')) {
      const relOut = path.normalize(pathname.slice('/api/native-out/'.length)).replace(/^(\.\.([/\\]))+/, '')
      const outFile = path.join(nativeOutRoot, relOut)
      if (outFile.startsWith(nativeOutRoot) && fs.existsSync(outFile) && fs.statSync(outFile).isFile()) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        return res.end(fs.readFileSync(outFile))
      }
      return sendJson(res, 404, { error: 'Native render image not found' })
    }

    // ── Comments API (studio-kit compatible) ────────────────────────────
    if (pathname === '/api/comments' && req.method === 'GET') {
      const status = url.searchParams.get('status') || 'all'
      const screenId = url.searchParams.get('screenId') || undefined
      return sendJson(res, 200, {
        cursor: commentStore.headSeq(),
        comments: commentStore.list({ status, screenId }),
      })
    }

    if (pathname === '/api/comments' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const created = commentStore.add(body)
      // Now, while the design is still the one the reviewer commented on.
      pictures.get(created).catch((e) => console.warn(`Comment picture failed: ${String(e.message || e).split('\n')[0]}`))
      return sendJson(res, 201, created)
    }

    const commentAction = pathname.match(/^\/api\/comments\/([a-zA-Z0-9_-]+)(?:\/(reply|resolve|reopen|picture))?$/)
    if (commentAction) {
      const [, cid, action] = commentAction
      if (req.method === 'DELETE' && !action) {
        const removed = commentStore.remove(cid)
        await pictures.remove(cid)
        return sendJson(res, 200, removed)
      }
      if (req.method === 'GET' && action === 'picture') {
        const c = commentStore.list().find((x) => x.id === cid)
        if (!c) return sendJson(res, 404, { error: 'Comment not found' })
        const { file } = await pictures.get(c)
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
        return res.end(fs.readFileSync(file))
      }
      if (req.method === 'POST' && action === 'reply') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, commentStore.reply(cid, body))
      }
      if (req.method === 'POST' && action === 'resolve') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, commentStore.resolve(cid, body))
      }
      if (req.method === 'POST' && action === 'reopen') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, commentStore.reopen(cid, body))
      }
    }

    // ── Live Match Web Renderer assets (served directly from the project's Match) ──
    // Older Match pins have CSS glass only. Keep their previews usable without
    // loading a second copy of the current renderer's filter engine.
    if (pathname === '/api/glass.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(fs.existsSync(path.join(project.webRendererDir, 'liquid-glass.js'))
        ? "export { applyLiquidGlass } from '/match/liquid-glass.js'"
        : 'export function applyLiquidGlass() {}')
    }
    if (pathname === '/match/match-tokens.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(project.readMatchRendererCss())
    }
    if (pathname.startsWith('/match/')) {
      const rel = path.normalize(pathname.slice('/match/'.length)).replace(/^(\.\.[/\\])+/, '')
      const target = path.join(project.webRendererDir, rel)
      if (target.startsWith(project.webRendererDir) && fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target)
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' })
        return res.end(fs.readFileSync(target))
      }
      return sendJson(res, 404, { error: 'Match renderer file not found' })
    }

    // Optional local native captures. Only expose regular PNGs from an opted-in directory.
    if (pathname === '/api/snapshots' || pathname.startsWith('/api/snapshots/')) {
      const dir = path.join(project.projectRoot, '.match-canvas', 'snapshots')
      const files = fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()
        ? fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && /[.]png$/i.test(f.name)).map(f => f.name).sort()
        : []
      if (pathname === '/api/snapshots') return sendJson(res, 200, files)
      const name = decodeURIComponent(pathname.slice('/api/snapshots/'.length))
      if (!files.includes(name)) return sendJson(res, 404, {error: 'Unknown snapshot'})
      res.writeHead(200, {'content-type':'image/png', 'cache-control':'no-store', 'x-content-type-options':'nosniff'})
      return res.end(fs.readFileSync(path.join(dir, name)))
    }

    // ── MatchCanvas static UI ───────────────────────────────────────────
    const rel = pathname === '/snapshots' ? 'snapshots.html' : pathname === '/' || pathname === '/states' ? 'index.html' : pathname.slice(1)
    const safeRel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '')
    const filePath = path.join(uiDir, safeRel)
    if (filePath.startsWith(uiDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath)
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' })
      return res.end(fs.readFileSync(filePath))
    }

    res.writeHead(404)
    res.end('Not found')
  } catch (e) {
    sendJson(res, 500, { error: String(e.message || e) })
  }
})

server.listen(opts.port, opts.host, () => {
  const idx = project.buildWorkspaceIndex()
  console.log(`\n  MatchCanvas  →  http://${opts.host}:${opts.port}/`)
  console.log(`  MCP endpoint →  http://${opts.host}:${opts.port}/mcp`)
  console.log(`  Project      →  ${idx.project.name} (${idx.project.screenCount} screens, ${idx.project.fragmentCount} fragments, ${idx.project.totalCases} cases)\n`)
})
