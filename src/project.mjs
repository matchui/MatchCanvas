import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * Semantic screen grouping for clean multi-row canvas layout.
 * Projects can override or extend this via an optional `match-canvas.json` in the project root.
 */
const DEFAULT_GROUPS = [
  {
    id: 'core',
    title: 'Core & Trails',
    screens: ['explore_list', 'trail_detail', 'trail_preview', 'discovery_feed', 'walk_summary', 'activity_detail', 'activity_photo_folder'],
  },
  {
    id: 'navigation',
    title: 'Navigation & Planning',
    screens: ['route_ahead', 'planner_sheet', 'planner_checkpoints', 'where_am_i', 'quick_mark', 'offline_area', 'race', 'peak_match_pro_chrome', 'nav_overlays'],
  },
  {
    id: 'social',
    title: 'Profile & Community',
    screens: ['profile', 'events_list', 'event_participants', 'event_onboarding', 'community_section', 'hike_rewards'],
  },
  {
    id: 'sheets',
    title: 'Sheets & Utility',
    screens: ['hike_sheet', 'app_sheets', 'share_sheet', 'create_hub', 'help', 'settings', 'crash_recovery'],
  },
  {
    id: 'onboarding',
    title: 'Auth & Onboarding',
    screens: ['onboarding', 'auth'],
  },
]

/**
 * Curated named node fragments extracted from full Match screens so designers and
 * developers can inspect and comment on standalone notices, cards, and banners
 * at their intrinsic height—just like Figma components.
 */
const BUILTIN_NODE_FRAGMENTS = [
  {
    id: 'ProfileActivitySyncNotice',
    title: 'ProfileActivitySyncNotice',
    subtitle: 'profile · profile_upload_notice (pending sync)',
    screenId: 'profile',
    part: 'body',
    nodeId: 'profile_upload_notice',
    backdrop: 'page',
    facts: {
      viewerIsSelf: true,
      tab: 'activity',
      queued: 2,
      oversized: false,
      uploading: false,
      items: [],
    },
  },
  {
    id: 'ProfileActivitySyncNoticeOversized',
    title: 'ProfileActivitySyncNotice · Oversized',
    subtitle: 'profile · profile_upload_notice (oversized warning)',
    screenId: 'profile',
    part: 'body',
    nodeId: 'profile_upload_notice',
    backdrop: 'page',
    facts: {
      viewerIsSelf: true,
      tab: 'activity',
      queued: 1,
      oversized: true,
      uploading: false,
      items: [],
    },
  },
  {
    id: 'ProfileActivitySyncNoticeUploading',
    title: 'ProfileActivitySyncNotice · Uploading',
    subtitle: 'profile · profile_upload_notice (busy)',
    screenId: 'profile',
    part: 'body',
    nodeId: 'profile_upload_notice',
    backdrop: 'page',
    facts: {
      viewerIsSelf: true,
      tab: 'activity',
      queued: 2,
      oversized: false,
      uploading: true,
      items: [],
    },
  },
  {
    id: 'ProfileErrorBanner',
    title: 'ProfileErrorBanner',
    subtitle: 'profile · profile_error',
    screenId: 'profile',
    part: 'body',
    nodeId: 'profile_error',
    backdrop: 'page',
    facts: {
      viewerIsSelf: true,
      error: 'Could not refresh your hikes. Check your connection and try again.',
    },
  },
  {
    id: 'HikeSheetRenameCard',
    title: 'HikeSheetRenameCard',
    subtitle: 'hike_sheet · hs_rename_card',
    screenId: 'hike_sheet',
    caseName: 'rename_open',
    nodeId: 'hs_rename_card',
    backdrop: 'sheet',
  },
  {
    id: 'HikeSheetDeleteConfirm',
    title: 'HikeSheetDeleteConfirm',
    subtitle: 'hike_sheet · hs_delete_confirm',
    screenId: 'hike_sheet',
    caseName: 'local_discard_confirm',
    nodeId: 'hs_delete_confirm',
    backdrop: 'sheet',
  },
]

function resolveProjectPath(rawDir) {
  const candidate = path.resolve(rawDir)
  if (!fs.existsSync(path.join(candidate, 'match.config.json'))) {
    throw new Error(`No match.config.json found in ${candidate}. Pass --project <path> or set MATCH_PROJECT.`)
  }
  return candidate
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export function loadProject(projectRootArg) {
  const projectRoot = resolveProjectPath(projectRootArg)
  const rawCfg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'match.config.json'), 'utf8'))
  const canvasOverrides = readJsonSafe(path.join(projectRoot, 'match-canvas.json'), {}) || {}

  const p = (rel) => (rel ? path.resolve(projectRoot, rel) : null)
  const screensDir = p(rawCfg.screens)
  const bundlesDir = p(rawCfg.bundlesOut)
  const fixturesDir = p(rawCfg.fixtures)
  const catalogPath = p(rawCfg.i18n?.catalog)
  const localesPath = p(rawCfg.i18n?.locales)
  const schemaPath = p(rawCfg.schema)
  const emergencyPath = path.join(projectRoot, 'Shared', 'emergency-numbers.json')
  const screenEntry = rawCfg.screenEntry || 'index.tsx'
  const matchRoot = rawCfg.match ? path.resolve(projectRoot, rawCfg.match) : null

  // Locate Match's built-in web renderer. An explicit `match` root wins;
  // then keep the historical project ./match and sibling ../Match fallbacks.
  const webRendererCandidates = [
    ...(matchRoot ? [path.join(matchRoot, 'packages', 'dev', 'web')] : []),
    path.join(projectRoot, 'match', 'packages', 'dev', 'web'),
    path.resolve(projectRoot, '..', 'Match', 'packages', 'dev', 'web'),
  ]
  const webRendererDir = webRendererCandidates.find((d) => fs.existsSync(path.join(d, 'renderer.js')))
  if (!webRendererDir) {
    throw new Error(`Could not locate @matchui/dev/web/renderer.js (checked ${webRendererCandidates.join(', ')})`)
  }

  const jsxBuildCandidates = [
    ...(matchRoot ? [path.join(matchRoot, 'packages', 'jsx', 'build.mjs')] : []),
    path.join(projectRoot, 'match', 'packages', 'jsx', 'build.mjs'),
    path.resolve(projectRoot, '..', 'Match', 'packages', 'jsx', 'build.mjs'),
  ]
  const jsxBuildScript = jsxBuildCandidates.find((f) => fs.existsSync(f)) || null

  const jsxRuntimeDir = jsxBuildScript
    ? path.join(path.dirname(jsxBuildScript), 'runtime')
    : null

  // Optional esbuild loader for fast single-screen rebuilds
  let esbuild = null
  const searchDirs = [projectRoot, ...(rawCfg.esbuildSearchDirs || []).map((d) => path.resolve(projectRoot, d))]
  for (const base of searchDirs) {
    const candidate = path.join(base, 'node_modules', 'esbuild')
    if (fs.existsSync(candidate)) {
      try {
        esbuild = require(candidate)
        break
      } catch {
        // ignore and continue searching
      }
    }
  }

  function listScreenIds() {
    if (!fs.existsSync(screensDir)) return []
    return fs
      .readdirSync(screensDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(screensDir, d.name, screenEntry)))
      .map((d) => d.name)
      .sort()
  }

  function readFixture(screenId) {
    const fp = path.join(fixturesDir, `${screenId}.json`)
    if (!fs.existsSync(fp)) return { cases: [] }
    return readJsonSafe(fp, { cases: [] }) || { cases: [] }
  }

  function writeFixture(screenId, content) {
    const fp = path.join(fixturesDir, `${screenId}.json`)
    fs.writeFileSync(fp, content, 'utf8')
  }

  function readManifest() {
    return readJsonSafe(path.join(bundlesDir, 'manifest.json'), { schemaVersion: 1, bundles: [] })
  }

  function readBundle(screenId) {
    const bp = path.join(bundlesDir, `${screenId}.js`)
    if (!fs.existsSync(bp)) return null
    return fs.readFileSync(bp, 'utf8')
  }

  function readCatalog() {
    return readJsonSafe(catalogPath, { strings: {} }) || { strings: {} }
  }

  function readLocales() {
    const raw = readJsonSafe(localesPath, null)
    if (Array.isArray(raw)) return raw
    if (raw && Array.isArray(raw.locales)) return raw.locales
    return [{ code: 'en', name: 'English', dir: 'ltr' }]
  }

  function readEmergencyNumbers() {
    if (!fs.existsSync(emergencyPath)) return null
    return fs.readFileSync(emergencyPath, 'utf8')
  }

  /**
   * Slice only the `.match-root` renderer styles from Match's theme.css so we get
   * 100% token & component parity without inheriting the legacy single-screen chrome.
   */
  function readMatchRendererCss() {
    const full = fs.readFileSync(path.join(webRendererDir, 'theme.css'), 'utf8')
    const marker = '.match-root {'
    const idx = full.indexOf(marker)
    return idx >= 0 ? full.slice(idx) : full
  }

  /**
   * Build the full catalog of screens, multi-part fragments, and named node fragments
   * for the canvas workspace.
   */
  function buildWorkspaceIndex() {
    const ids = listScreenIds()
    const manifest = readManifest()
    const bundleMap = new Map((manifest?.bundles || []).map((b) => [b.id, b]))
    const groupConfig = canvasOverrides.groups || DEFAULT_GROUPS
    const screenToGroup = new Map()
    for (const g of groupConfig) {
      for (const s of g.screens) screenToGroup.set(s, g.id)
    }

    const screens = []
    const partFragments = []

    for (const id of ids) {
      const fx = readFixture(id)
      const cases = Array.isArray(fx.cases) ? fx.cases : []
      const bundleMeta = bundleMap.get(id) || null
      const parts = [...new Set(cases.map((c) => c.part).filter(Boolean))].sort()
      const fullCases = cases.filter((c) => !c.part)
      const defaultCase = (fullCases[0] || cases[0])?.name || ''

      screens.push({
        id,
        kind: 'screen',
        title: formatScreenTitle(id),
        group: screenToGroup.get(id) || 'other',
        sourceFile: path.relative(projectRoot, path.join(screensDir, id, screenEntry)),
        bundleVersion: bundleMeta?.version || '1.0.0',
        sha256: bundleMeta?.sha256 || '',
        bytes: bundleMeta?.bytes || 0,
        defaultCase,
        parts,
        cases: cases.map((c) => ({
          name: c.name,
          part: c.part || '',
          hasTaps: Array.isArray(c.taps) && c.taps.length > 0,
          tapCount: Array.isArray(c.taps) ? c.taps.length : 0,
          hasConfig: Boolean(c.config && Object.keys(c.config).length > 0),
        })),
      })

      // Auto-discover every multi-part fragment as a first-class Fragment artboard
      for (const partName of parts) {
        const partCases = cases.filter((c) => c.part === partName)
        const isMapOverlay =
          id === 'nav_overlays' ||
          id === 'trail_preview' ||
          id === 'route_ahead' ||
          id === 'discovery_feed' ||
          id === 'planner_sheet' ||
          id === 'peak_match_pro_chrome'
        const backdrop = isMapOverlay
          ? 'map'
          : id === 'app_sheets' || id === 'share_sheet' || partName === 'dialog' || partName === 'confirm'
            ? 'sheet'
            : 'page'
        const capsuleParts = new Set([
          'discovery_feed:rail',
          'nav_overlays:recenter',
          'nav_overlays:peer_label',
          'nav_overlays:race_clock',
          'trail_preview:banner',
          'trail_preview:status',
          'route_ahead:top',
          'route_ahead:tools',
        ])
        const glassChrome = capsuleParts.has(`${id}:${partName}`)
          ? 'capsule'
          : isMapOverlay
            ? 'card'
            : null
        partFragments.push({
          id: `${id}__${partName}`,
          kind: 'fragment-part',
          title: `${formatScreenTitle(id)} · ${formatScreenTitle(partName)}`,
          subtitle: `${id} (part: "${partName}")`,
          screenId: id,
          part: partName,
          group: isMapOverlay ? 'frag-overlays' : 'frag-parts',
          backdrop,
          glassChrome,
          defaultCase: partCases[0]?.name || '',
          cases: partCases.map((c) => ({
            name: c.name,
            part: c.part || '',
            hasTaps: Array.isArray(c.taps) && c.taps.length > 0,
            tapCount: Array.isArray(c.taps) ? c.taps.length : 0,
          })),
        })
      }
    }

    // Include curated & project-configured named node fragments (e.g. ProfileActivitySyncNotice)
    const configuredFragments = Array.isArray(canvasOverrides.fragments)
      ? canvasOverrides.fragments
      : BUILTIN_NODE_FRAGMENTS
    const screenSet = new Set(ids)
    const nodeFragments = configuredFragments
      .filter((f) => screenSet.has(f.screenId))
      .map((f) => ({
        ...f,
        kind: 'fragment-node',
        group: f.group || 'frag-components',
      }))

    const groups = [
      ...groupConfig.map((g) => ({ id: g.id, title: g.title, section: 'screens' })),
      ...(screens.some((s) => s.group === 'other') ? [{ id: 'other', title: 'Other Screens', section: 'screens' }] : []),
      { id: 'frag-components', title: 'Component Fragments (Notices & Cards)', section: 'fragments' },
      { id: 'frag-parts', title: 'Screen Sub-Parts & Sheets', section: 'fragments' },
      { id: 'frag-overlays', title: 'Navigation Overlay Fragments', section: 'fragments' },
    ]

    return {
      project: {
        name: rawCfg.name || path.basename(projectRoot),
        root: projectRoot,
        schemaVersion: rawCfg.schemaVersion || 1,
        screenCount: screens.length,
        fragmentCount: nodeFragments.length + partFragments.length,
        totalCases: screens.reduce((acc, s) => acc + s.cases.length, 0),
        hasEsbuild: Boolean(esbuild),
      },
      groups,
      screens,
      fragments: [...nodeFragments, ...partFragments],
      // Long-text matrix variants drawn under every case (ui/matrix.js). Absent: the fast loop's
      // `match-dev fast --matrix` set (en, dark, de, th, w320, big); false turns it off;
      // [{ tag, locale, theme, width, big }] replaces it.
      matrix: canvasOverrides.matrix ?? null,
    }
  }

  /**
   * Rebuild all or a single JSX bundle when source files change.
   */
  function rebuildBundles() {
    const t0 = Date.now()
    const r = rawCfg.build
      ? spawnSync(rawCfg.build, { cwd: projectRoot, encoding: 'utf8', shell: true })
      : jsxBuildScript
        ? spawnSync(process.execPath, [jsxBuildScript], { cwd: projectRoot, encoding: 'utf8' })
        : null
    if (!r) return { ok: false, error: 'match/packages/jsx/build.mjs not found' }
    const ms = Date.now() - t0
    if (r.status !== 0) {
      return { ok: false, ms, error: (r.stderr || r.stdout || 'JSX build failed').trim() }
    }
    return { ok: true, ms }
  }

  return {
    projectRoot,
    screensDir,
    bundlesDir,
    fixturesDir,
    catalogPath,
    localesPath,
    schemaPath,
    screenEntry,
    matchRoot,
    webRendererDir,
    jsxRuntimeDir,
    esbuild,
    listScreenIds,
    readFixture,
    writeFixture,
    readManifest,
    readBundle,
    readCatalog,
    readLocales,
    readEmergencyNumbers,
    readMatchRendererCss,
    buildWorkspaceIndex,
    rebuildBundles,
  }
}

function formatScreenTitle(id) {
  return id
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}
