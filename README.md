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
- An MCP JSON-RPC endpoint is served at `POST /mcp` exposing:
  - `list_screens` — list all screens, cases, parts, and named fragments
  - `list_comments` / `wait_for_comments` — read or long-poll pinned review comments
  - `claim_comments` / `reply_comment` / `resolve_comment` / `add_comment` — collaborate on review threads

## Headless / CLI Companion (`match-dev`)

For headless PNG captures, overflow/i18n audits, and native UIKit and Android Views parity checks from the project root:

```bash
node match/bin/match.mjs jsx                                  # build JSX bundles
node match/bin/match.mjs dev fast <screen> --dark --platform ios   # headless web PNG + audit
node match/bin/match.mjs dev shot <screen> --dark --ios            # native UIKit PNG
```
