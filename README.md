# Match Canvas

High-fidelity multi-screen & component-fragment design canvas on the web for **Match JSX** projects, with Figma-style pinned commenting, instant hot-reload, and an MCP feedback server for AI agents.

## How Match JSX & Match Canvas Fit Together

```
match-screens/screens/<id>/index.tsx   (Match JSX — TypeScript/TSX)
        │  node match/bin/match.mjs jsx  (esbuild → ES2019 IIFE bundle)
        ▼
Shared/match-bundles/<id>.js           (pure JS; runs in JSC on iOS, QuickJS on Android, Node/Browser in dev)
        │  emits Match UI v1 wire JSON ({ v: 1, lead, peek, body, foot, dialog, sheet, bg, footFloat, anim })
        ▼
Renderers (same wire JSON everywhere)
  ├── iOS:          MatchUIKit (Mac Catalyst)
  ├── Android:      Android Views (layoutlib)
  └── Web / Canvas: match/packages/dev/web/{renderer.js, theme.css, icons.js, slots.js}
```

### Match JSX Key Concepts
- **Single-pass declarative UI**: JSX components lower directly to Match UI wire JSON (no DOM/React Native host bridge).
- **Component-scoped hooks**: `useState`, `useReducer`, `useMemo`, `useRef` are scoped per component instance path + `key`.
- **Closure taps**: `onTap={() => ...}` compiles to stable `@<nodeId>` wire actions; `useAction` registers host-addressable action names.
- **Typed i18n**: Bare string props are compile-time-checked catalog keys (`match-screens/generated/catalog.d.ts` from `Shared/i18n/catalog.json`); dynamic data uses `lit(...)` and `num(...)`.
- **Fixtures & fragments**: Each screen has fixture cases in `Tests/match-fixtures/<id>.json` (facts, configs, taps, parts). Match Canvas executes the compiled bundle against those fixtures and renders both full screens and standalone node fragments (`nodeId`).

## Running Match Canvas

```bash
# Default: port 4190, project ../onlyTrails
npm start

# Custom project & port
node src/server.mjs --project /path/to/match-project --port 4190
```

Open `http://127.0.0.1:4190` in a browser.

### Liquid Glass in iOS previews

Open a state in Chrome or Edge, or zoom the States grid to at least 50%. Canvas uses the project's Match web renderer for live refraction, highlights and shadows, including toolbar groups, tab bars and glass fragments. The glass samples the selected page background. Small thumbnails and the audit matrix skip refraction to keep scrolling responsive. Safari, Firefox and projects with an older Match renderer use CSS lighting and blur. Android keeps its native material styling.

To check a fixture with glass in both appearances, run `node src/check.mjs --project /path/to/project --glass home/chat --out /tmp/glass`. Replace `home/chat` with the screen and fixture name. The check needs Chrome, playwright-core and a Match version with `packages/dev/web/liquid-glass.js`. The optional output directory receives the normal previews and a striped backdrop for inspecting distortion at the edges.

### Large text

Select **Large text** or open `/?screen=profile&big=1` to re-evaluate JSX with
`dynamicType: "accessibility2"`. The browser and `match-dev fast --big` share
text metrics from UIKit and Android Views. Select **iOS + Android** to compare.
Use **Native** for snapshots with the actual platform renderers. Custom slots are
placeholders. Font fallback and platform line breaking can differ in the browser.

To use OnlyTrails’ existing Android Sailbox for Native, start Canvas from OnlyTrails
with `MATCH_DEV_ANDROID_RUNNER="$PWD/scripts/build-android-sailbox.sh" node ../MatchCanvas/src/server.mjs --project "$PWD"`.
This sends build inputs and selected fixture data to the box. The browser-only
preview runs locally and needs no Sailbox.

### UI states

Open **States** in the toolbar or **In context** on a fragment. Search by screen,
part or case. Select a preview, use the arrow keys to move and Escape to return.
Named fragments are outlined inside their full screen. Hover a triangle for warnings.

```sh
node src/check.mjs --project ../onlytrails --states
node src/check.mjs --project ../onlytrails --states --platform android --filter radio --details
node --test src/state-cases.test.mjs
```

Canvas groups previews into pages of 48. Search updates the match count while
you type and applies the filter after 130 ms or on Enter. Canvas draws visible
phones first, prepares nearby rows in the background and retains up to 96
recent thumbnails. Error badges cover rendered previews only.

The overview keeps the glass gradients and skips live backdrop blur. Opening a
phone starts a fresh interactive session with full effects. Escape restores the
grid position. Changes to fixtures, bundles, translations or device settings
invalidate rendered previews.

The headless check bypasses the thumbnail cache and renders every matching
fixture and named fragment at 390 × 844 in one Chrome tab. It checks light and
dark mode unless a screen forces a scheme. It fails on replay errors, missing
fragments, missing text or icons, horizontal overflow, JS exceptions and empty
selections. Layout warnings are advisory. Use `--details` for the affected cases.

A project can supply `match-canvas.context.mjs` in its root. Its optional
`companions(id, part)` returns sibling part names to read from the same session.
Export `compose({ id, part, screen, parts }, { draw, host, over, map, shade, phone })`
to lay out layers. For example, call `map()` then `draw(screen, 'sheet')`, or call
`over(host('profile', 'signed_in'))` for a sheet over a named case. Without this
module Canvas draws the complete fixture screen.

### Hot Reload
The server watches:
- `<project>/match-screens/screens/**` → automatically rebuilds JSX bundles and broadcasts `bundles_rebuilt` over SSE.
- `<project>/Tests/match-fixtures/*.json` → refreshes affected artboards.
- `<project>/Shared/i18n/*.json` → reloads translations.
- `<project>/match/packages/dev/web/*` and `ui/*` → reloads renderer styles/scripts.

### Project Configuration
Match Canvas reads `<project>/match.config.json` (screens, bundles, fixtures, i18n catalog) and optionally `<project>/match-canvas.json` to customize artboard groups and standalone component fragments.

## Comments & Agent MCP Endpoint

- Review pins and freehand annotations are persisted append-only to `<project>/.match-canvas/comments.jsonl`.
- Each comment gets a picture as it is written: the screen in the reviewer's view, with their drawing and text. It is saved in `<project>/.match-canvas/pictures/<id>.png` and served at `GET /api/comments/<id>/picture`. It needs Chrome and `playwright-core`, found as `src/check.mjs` finds them. Older comments get theirs when first read, saved as `<id>.later.png` if the design has changed since. The picture replays the fixture, so taps made by hand before commenting are not in it.
- An MCP JSON-RPC endpoint is served at `POST /mcp` exposing:
  - `list_screens` — list all screens, cases, parts, and named fragments
  - `list_comments` / `wait_for_comments` — read or long-poll pinned review comments, each with its picture
  - `comment_picture` — one comment's picture again
  - `claim_comments` / `reply_comment` / `resolve_comment` / `add_comment` — collaborate on review threads

## Headless / CLI Companion (`match-dev`)

For headless PNG captures, overflow/i18n audits, and native UIKit and Android Views parity checks from the project root:

```bash
node match/bin/match.mjs jsx                                  # build JSX bundles
node match/bin/match.mjs dev fast <screen> --dark --platform ios   # headless web PNG + audit
node match/bin/match.mjs dev shot <screen> --dark --ios            # native UIKit PNG
```

In the project context module, export an optional `palettes` object such as
`{ light: { land: '#fffaf0' }, dark: { land: '#152220' } }`. Use
`var(--land)` in the composed DOM or SVG. **States → Colors** edits the
six-digit hex colors live across all visible cases of each appearance.
Reset restores project defaults. Export JSON saves a draft before reload.

### Native snapshot comparison

Place PNGs captured by a native host in the project's `.match-canvas/snapshots/` and visit `/snapshots`. Select two captures or choose None for a single view. Actual pixels toggles full-resolution inspection. Refresh picks up new files. The local server exposes these images to anyone with access to the server, so keep the default loopback binding when reviewing private work.

## Compare MatchApps fixtures with UIKit

Start the Canvas server for the project after building its app. On a Mac with Xcode, Chrome and Playwright Core, run the following from MatchApps.

```sh
node ../MatchCanvas/src/parity.mjs --app form
open build/parity/form/index.html
```

The command checks that the browser and UIKit load identical bundle bytes. It replays every fixture on both renderers at 390, 320 and 430 points, with matching phone insets. The default report includes viewport screenshots, measured labels and a JSON summary. Use `--widths 390 --only home,replay` for a focused run. Use `--out` to keep a separate report. The default server port is 4191. Override it with `--port`. Use `--match` for a framework checkout outside the sibling Match directory.

- Use `expectPages` for the pushed page IDs in order and `expectSheet` for the active sheet ID or null. UIKit automatically plays fixture taps, events and time advances. A dropped tap or a destination mismatch fails verification.
- Use `expectText` for required content and `expectVisible` for exact labels that must be in the initial viewport on both renderers. Keep below-the-fold content out of the latter. A label inside a floating overlay's bounds can still be occluded.
- Review label counts, line wrapping, visibility changes and position differences over 12 points. Positions use the median vertical offset of shared visible labels to account for system chrome. Duplicate labels are excluded from position matching. A mean pixel difference over 10% also requests review. Add `--strict` to fail on any review flag.
- The native side uses UIKit on Mac Catalyst. Standard sheets are also projected at phone width. Glass compositing, interactive transitions, camera slots and watchOS still need device checks. The pixel scores include system chrome.

Run `node --test src/layout-parity.test.mjs` in MatchCanvas to test the comparison rules.
