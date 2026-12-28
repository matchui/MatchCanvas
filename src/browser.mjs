import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

/** Playwright from the project, or the one agent-browser installed. */
async function loadPlaywright(project) {
  const nvm = path.join(os.homedir(), '.nvm/versions/node')
  const candidates = [
    path.join(project, 'node_modules/playwright-core/index.mjs'),
    path.join(project, 'web/node_modules/playwright-core/index.mjs'),
    ...(fs.existsSync(nvm) ? fs.readdirSync(nvm, { withFileTypes: true }) : []).flatMap((d) =>
      d.isDirectory() ? [path.join(nvm, d.name, 'lib/node_modules/agent-browser/node_modules/playwright-core/index.mjs')] : []),
  ]
  for (const c of candidates) if (fs.existsSync(c)) return import('file://' + c)
  return createRequire(import.meta.url)('playwright-core')
}

export async function launchChrome(project) {
  const { chromium } = await loadPlaywright(project)
  const executablePath = process.env.MATCH_DEV_CHROME || process.env.CHROME_PATH
  return chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' })
}
