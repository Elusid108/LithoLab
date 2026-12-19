/** Full-screen view of the generated preview canvases (corner expand buttons). */
let overlay: HTMLDivElement | null = null

function close(): void {
  overlay?.remove()
  overlay = null
  document.removeEventListener('keydown', onKey, true)
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation()
    close()
  }
}

function open(src: HTMLCanvasElement, title: string): void {
  close()
  const copy = document.createElement('canvas')
  copy.width = src.width
  copy.height = src.height
  copy.getContext('2d')?.drawImage(src, 0, 0)
  copy.className = 'preview-zoom-canvas'

  overlay = document.createElement('div')
  overlay.className = 'preview-zoom'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-label', title)
  const bar = document.createElement('div')
  bar.className = 'preview-zoom-bar'
  const h = document.createElement('span')
  h.textContent = title
  const x = document.createElement('button')
  x.type = 'button'
  x.className = 'cancel-btn'
  x.textContent = 'Close'
  x.addEventListener('click', close)
  bar.append(h, x)
  overlay.append(bar, copy)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close()
  })
  document.body.append(overlay)
  document.addEventListener('keydown', onKey, true)
  x.focus()
}

export function initPreviewZoom(): void {
  document.querySelectorAll<HTMLButtonElement>('.expand-btn[data-canvas]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const c = document.getElementById(btn.dataset.canvas ?? '') as HTMLCanvasElement | null
      if (c && c.width > 0 && c.height > 0) open(c, btn.dataset.title ?? 'Preview')
    })
  })
}
