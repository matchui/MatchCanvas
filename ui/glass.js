// Share Match's filter cache and visibility observers. This also covers chrome
// created by Canvas itself, outside the renderer's body and footer subtrees.
import { applyLiquidGlass } from '/api/glass.js'

// Match delegates the full-bleed backdrop to Canvas on phone previews.
export function screenBackground(screen) {
  const raw = String(screen.pg?.at(-1)?.bg || screen.bg || '').trim()
  const stops = raw.replace(/^radial:/, '').split(',').map(s => s.trim()).filter(Boolean)
  if (stops.length < 2) return stops[0] || ''
  return raw.startsWith('radial:')
    ? `radial-gradient(ellipse 90% 55% at 50% 0%, ${stops.join(', ')})`
    : `linear-gradient(180deg, ${stops.join(', ')})`
}

export function canvasGlass(root) {
  if (root.dataset.platform !== 'ios') return
  for (const row of root.querySelectorAll('.m-navbar > :first-child')) {
    // UIKit puts adjacent bar items on one 44pt platter, with the title outside.
    for (const group of [row.firstElementChild, row.lastElementChild]) {
      if (!group?.querySelector(':scope > button, :scope > .m-menu-wrap')) continue
      // Explicitly tinted or prominent buttons already carry their own material.
      if (group.querySelector(':scope > button.m-glass, :scope > button.m-glass-dark')) continue
      group.classList.add('mc-platter', 'm-glass')
      for (const button of group.querySelectorAll(':scope > .m-menu-wrap > button.m-glass')) {
        button.classList.remove('m-glass')
      }
    }
    const back = row.firstElementChild?.firstElementChild
    if (back?.matches('button.m-btn-plain') && ['‹ Back', '‹'].includes(back.textContent)) {
      back.setAttribute('aria-label', 'Back')
      back.textContent = ''
      back.classList.add('mc-back')
    }
  }
  for (const tabs of root.querySelectorAll('.m-native-tabs')) {
    tabs.classList.add('m-glass')
    // Match hardcodes translucent white inactive labels for its opaque dark dock.
    for (const item of tabs.querySelectorAll(':scope > button')) {
      if (item.style.color.startsWith('rgba(255, 255, 255,')) item.style.color = 'var(--m-soft)'
    }
  }
  applyLiquidGlass(root)
}

// Avoid running hundreds of displacement filters on tiny thumbnails. Rebind
// only when crossing this threshold, never on each frame of a pan or zoom.
export function glassZoom(stage, scale) {
  const small = scale < 0.5
  if (stage.hasAttribute('data-thumbnails') === small) return
  stage.toggleAttribute('data-thumbnails', small)
  const grid = stage.querySelector('.mc-state-overview')
  if (grid) applyLiquidGlass(grid)
}
