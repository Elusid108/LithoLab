/** Right-click "Reset to default" on number and select fields. */
type Field = HTMLInputElement | HTMLSelectElement
let menu: HTMLDivElement | null = null

function closeMenu(): void {
  menu?.remove()
  menu = null
}

function lithoDefault(el: Field): string | null {
  if (el.dataset.default !== undefined) return el.dataset.default
  if (el instanceof HTMLSelectElement) {
    const o = Array.from(el.options).find((x) => x.defaultSelected)
    return o ? o.value : null
  }
  return el.defaultValue === '' ? null : el.defaultValue
}

/** `frameDefault` maps a data-k path to its default value (or undefined). */
export function initResetMenu(frameDefault: (path: string) => string | undefined): void {
  document.addEventListener('contextmenu', (e) => {
    const el = (e.target as HTMLElement).closest<Field>('input[type="number"], select')
    if (!el || el.disabled || el.closest('#settingsOverlay')) return
    const def = el.dataset.k ? frameDefault(el.dataset.k) : lithoDefault(el)
    if (def === null || def === undefined) return
    e.preventDefault()
    closeMenu()
    const m = document.createElement('div')
    m.className = 'reset-menu'
    m.setAttribute('role', 'menu')
    const b = document.createElement('button')
    b.type = 'button'
    b.setAttribute('role', 'menuitem')
    const same = el.value === def
    b.textContent = same ? 'Already at default' : `Reset to default (${def})`
    b.disabled = same
    b.addEventListener('click', () => {
      el.value = def
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      closeMenu()
    })
    m.append(b)
    document.body.append(m)
    const x = Math.min(e.clientX, window.innerWidth - m.offsetWidth - 8)
    const y = Math.min(e.clientY, window.innerHeight - m.offsetHeight - 8)
    m.style.left = `${Math.max(4, x)}px`
    m.style.top = `${Math.max(4, y)}px`
    menu = m
    b.focus()
  })
  document.addEventListener('mousedown', (e) => {
    if (menu && !menu.contains(e.target as Node)) closeMenu()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMenu()
  })
  window.addEventListener('blur', closeMenu)
  window.addEventListener('scroll', closeMenu, true)
}
