// Executed by Playwright in the artboard. Measure text, excluding underlying pages.
export function measureCanvas(root) {
  const frame = root.getBoundingClientRect()
  const surface = root.querySelector('.m-sheet-overlay .m-sheet') || root
  const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT)
  const labels = []
  function record(parent, text, rect, lines) {
    if (!rect.width || !rect.height) return
    const inside = (a, b, lo, hi) => a >= lo - 1 && b <= hi + 1
    let visible = true
    for (let el = parent; el && el !== root.parentElement; el = el.parentElement) {
      const style = getComputedStyle(el),
        box = el.getBoundingClientRect()
      if (
        (el === root || style.overflowX !== 'visible') &&
        !inside(rect.left, rect.right, box.left, box.right)
      )
        visible = false
      if (
        (el === root || style.overflowY !== 'visible') &&
        !inside(rect.top, rect.bottom, box.top, box.bottom)
      )
        visible = false
    }
    labels.push({
      text,
      visible,
      x: rect.left + rect.width / 2 - frame.left,
      y: rect.top + rect.height / 2 - frame.top,
      lines,
    })
  }
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement
    if (
      !node.textContent.trim() ||
      parent.closest('svg,style,script,.mc-statusbar') ||
      !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      continue
    const range = document.createRange()
    range.selectNodeContents(node)
    record(
      parent,
      node.textContent,
      range.getBoundingClientRect(),
      new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size,
    )
  }
  // UITextField exposes its placeholder as a label. Browser placeholders
  // are pseudo-elements outside the text walker. Never collect input values.
  for (const el of surface.querySelectorAll('input:placeholder-shown')) {
    if (!el.placeholder || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    const css = getComputedStyle(el),
      style = getComputedStyle(el, '::placeholder'),
      box = el.getBoundingClientRect()
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.font = style.font || css.font
    const start = box.left + parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth)
    const end = box.right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth)
    const w = Math.min(end - start, ctx.measureText(el.placeholder).width),
      h = parseFloat(css.fontSize)
    const x =
      css.textAlign === 'center'
        ? (start + end - w) / 2
        : css.direction === 'rtl' || css.textAlign === 'right'
          ? end - w
          : start
    record(el, el.placeholder, new DOMRect(x, box.top + (box.height - h) / 2, w, h), 1)
  }
  return { labels, width: frame.width, height: frame.height }
}

const norm = (text) => text.trim().replace(/\s+/g, ' ')
function group(labels) {
  const map = new Map()
  for (const label of labels) {
    const key = norm(label.text)
    if (!map.has(key)) map.set(key, [])
    // UIKit can paint both tab material layers at the same coordinate.
    const same = map
      .get(key)
      .some((l) => Math.abs(l.x - label.x) < 1 && Math.abs(l.y - label.y) < 1 && l.visible === label.visible)
    if (!same) map.get(key).push(label)
  }
  return map
}

export function compareLayout(web, native, required = [], tolerance = 12) {
  const errors = [],
    review = []
  if (!web || !native || !web.labels || !native.labels)
    return { errors: ['Missing render measurements'], review }
  if (JSON.stringify(web.pages) !== JSON.stringify(native.pages) || web.sheet !== native.sheet)
    errors.push('Navigation or sheet differs between renderers')
  const a = group(web.labels),
    b = group(native.labels)
  for (const text of required)
    for (const [map, name] of [
      [a, 'Canvas'],
      [b, 'UIKit'],
    ])
      if (!map.get(norm(text))?.some((x) => x.visible)) errors.push(name + ' missing visible ' + text)
  const pairs = []
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(key) || [],
      right = b.get(key) || []
    if (left.length !== right.length && [...left, ...right].some((l) => l.visible))
      review.push('Label count ' + key + ' (' + left.length + ' vs ' + right.length + ')')
    // Never compare ambiguous duplicates by traversal order.
    if (left.length === 1 && right.length === 1) pairs.push([key, left[0], right[0]])
  }
  if ((a.size || b.size) && !pairs.length && ![...a.keys()].some((k) => b.has(k)))
    errors.push('No matching labels')
  // A Catalyst window has different system chrome. Remove only the common y translation.
  const shifts = pairs
    .filter(([, l, r]) => l.visible && r.visible)
    .map(([, l, r]) => r.y - l.y)
    .sort((a, b) => a - b)
  const dy = shifts.length >= 3 ? shifts[Math.floor(shifts.length / 2)] : 0
  if (Math.abs(dy) > 70) review.push('Vertical shift ' + Math.round(dy) + 'pt')
  for (const [key, l, r] of pairs) {
    if (l.visible !== r.visible) review.push('Visibility ' + key)
    if (!l.visible && !r.visible) continue
    if (l.lines !== r.lines) review.push('Wrapping ' + key + ' (' + l.lines + ' vs ' + r.lines + ')')
    const dx = Math.round(r.x - l.x),
      delta = Math.round(r.y - l.y - dy)
    if (Math.abs(dx) > tolerance || Math.abs(delta) > tolerance)
      review.push('Position ' + key + ' (' + dx + ', ' + delta + 'pt)')
  }
  return { errors, review, matched: pairs.length, offsetY: Math.round(dy) }
}
