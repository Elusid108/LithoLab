/**
 * Calibrate from photo: sample the colour of each printed layer from a photo of calibration
 * swatches and write it straight into LithoLab's palette.
 *
 * Derived from LithoPalletGen (https://github.com/Elusid108/LithoPalletGen, same author): the
 * area-averaging eyedropper, the photo viewer and the per-layer palette builder.
 */
import { colorToHSL, hexToColor } from '../util/colorUtil'
import {
  findPaletteKey,
  normalizeHex,
  paletteHooks,
  renderPaletteManager,
  savePalette,
  type PaletteEntry,
  type PaletteLayerHSL,
} from './paletteManager'
import { resolveFilament } from '../../export/filamentCatalog'
import { mountFilamentPicker, type FilamentPicker } from './filamentPicker'

const BOX_SIZE_KEY = 'litholab.calibrate.boxSize'
const WHITE_HEX = '#FFFFFF'
const NEW = '__new__'
const MAX_LAYERS = 20
const NO_PHOTO = 'Add a photo of your printed swatches first.'

interface Photo {
  img: HTMLImageElement
  thumb: string
}

/** The colour being calibrated. `key` is its palette key, or null for a new colour. */
interface Working {
  key: string | null
  name: string
  hex: string
  count: number
  /** Layers sampled in this session, by layer number: #rrggbb. */
  samples: Record<number, string>
}

const photos: Photo[] = []
let current = -1
let working: Working = { key: null, name: '', hex: '#', count: 5, samples: {} }
/** Layer the eyedropper will fill, or null when it is off. */
let target: number | null = null
let boxSize = 64
let bound = false
let filament: FilamentPicker | null = null

const el = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

function isOpen(): boolean {
  return el('calibrateOverlay')?.style.display === 'flex'
}

/* ---------- open / close ---------- */

export function openCalibrate(hex?: string): void {
  bind()
  const palette = paletteHooks().getPalette()
  const key = (hex && findPaletteKey(palette, hex)) || Object.keys(palette).find((k) => palette[k]!.active !== false) || null
  load(key)
  el('calibrateOverlay').style.display = 'flex'
  drawPhoto()
}

export function closeCalibrate(): void {
  stopEyedropper()
  el('calibrateOverlay').style.display = 'none'
}

/* ---------- colour being calibrated ---------- */

function layerNumbers(entry: PaletteEntry | undefined): number[] {
  return Object.keys(entry?.layers ?? {})
    .map((k) => parseInt(k, 10))
    .filter((n) => Number.isFinite(n) && n > 0)
}

function load(key: string | null): void {
  stopEyedropper()
  const palette = paletteHooks().getPalette()
  const entry = key ? palette[key] : undefined
  working = entry
    ? {
        key,
        name: entry.name ?? '',
        hex: normalizeHex(key!),
        count: Math.min(MAX_LAYERS, Math.max(1, ...layerNumbers(entry))),
        samples: {},
      }
    : { key: null, name: '', hex: '#', count: 5, samples: {} }
  setMessage('')
  renderSide()
}

/** CSS colour of a layer as stored in the palette, or '' when it has none. */
function storedCss(layer: number): string {
  if (!working.key) return ''
  const sub = paletteHooks().getPalette()[working.key]?.layers?.[String(layer)] as
    | (Partial<PaletteLayerHSL> & { hexcode?: string })
    | undefined
  if (!sub) return ''
  if (typeof sub.hexcode === 'string') return sub.hexcode
  if (typeof sub.H === 'number' && typeof sub.S === 'number' && typeof sub.L === 'number') {
    return `hsl(${sub.H}, ${sub.S}%, ${sub.L}%)`
  }
  return ''
}

function renderSide(): void {
  const palette = paletteHooks().getPalette()
  const select = el<HTMLSelectElement>('calColor')
  select.replaceChildren()
  const keys = Object.keys(palette)
  const ordered = [...keys.filter((k) => palette[k]!.active !== false), ...keys.filter((k) => palette[k]!.active === false)]
  for (const k of ordered) {
    const o = document.createElement('option')
    o.value = k
    o.textContent = `${palette[k]!.name ?? k}${palette[k]!.active === false ? ' (not in use)' : ''}`
    select.append(o)
  }
  const add = document.createElement('option')
  add.value = NEW
  add.textContent = 'New colour…'
  select.append(add)
  select.value = working.key ?? NEW

  const isBase = working.key !== null && normalizeHex(working.key) === WHITE_HEX
  const name = el<HTMLInputElement>('calName')
  name.value = working.name
  name.disabled = isBase
  const hex = el<HTMLInputElement>('calHex')
  hex.value = working.hex
  hex.disabled = working.key !== null
  el<HTMLInputElement>('calLayers').value = String(working.count)
  filament?.set(working.key ? resolveFilament(palette[working.key], working.key) : null)
  renderRows()
}

function renderRows(): void {
  const rows = el('calRows')
  rows.replaceChildren()
  let filled = 0
  for (let layer = 1; layer <= working.count; layer++) {
    const sampled = working.samples[layer]
    const css = sampled ?? storedCss(layer)
    if (css) filled++
    const row = document.createElement('div')
    row.className = 'cal-row' + (target === layer ? ' picking' : '')

    const num = document.createElement('span')
    num.className = 'cal-row-num'
    num.textContent = String(layer)
    const swatch = document.createElement('span')
    swatch.className = 'cal-row-swatch' + (css ? '' : ' empty')
    if (css) swatch.style.background = css
    const value = document.createElement('span')
    value.className = 'cal-row-value'
    value.textContent = sampled ? `${sampled} (new)` : css ? 'current' : 'not sampled'

    const pick = document.createElement('button')
    pick.type = 'button'
    pick.className = 'cal-row-btn'
    pick.textContent = target === layer ? 'Picking…' : 'Sample'
    pick.title = `Sample layer ${layer} from the photo`
    pick.addEventListener('click', () => (target === layer ? stopEyedropper() : startEyedropper(layer)))

    const clear = document.createElement('button')
    clear.type = 'button'
    clear.className = 'cal-row-btn subtle'
    clear.textContent = 'Undo'
    clear.title = 'Discard this new sample'
    clear.disabled = !sampled
    clear.addEventListener('click', () => {
      delete working.samples[layer]
      renderRows()
    })

    row.append(num, swatch, value, pick, clear)
    rows.append(row)
  }
  const pending = Object.keys(working.samples).length
  el('calBadge').textContent = `${filled}/${working.count} layers${pending ? `, ${pending} not saved` : ''}`
}

function setMessage(text: string, bad = false): void {
  const m = el('calMessage')
  m.textContent = text
  m.classList.toggle('bad', bad)
}

/* ---------- saving into LithoLab's palette ---------- */

function hsl(hex: string): PaletteLayerHSL {
  const [h, s, l] = colorToHSL(hexToColor(hex))
  const r = (n: number): number => Math.round(n * 10) / 10
  return { H: r(h), S: r(s), L: r(l) }
}

function save(): void {
  const hooks = paletteHooks()
  const palette = hooks.getPalette()
  const name = el<HTMLInputElement>('calName').value.trim()
  let key = working.key
  let entry: PaletteEntry
  if (key) {
    entry = palette[key]!
  } else {
    const hex = el<HTMLInputElement>('calHex').value.trim().toUpperCase()
    if (!/^#[0-9A-F]{6}$/.test(hex)) return setMessage('Enter the base colour as #RRGGBB.', true)
    if (findPaletteKey(palette, hex)) return setMessage('That base colour is already in the palette. Choose it from the list.', true)
    if (!name) return setMessage('Give the new colour a name.', true)
    key = hex
    entry = { name, active: true, layers: {} }
  }
  const layers: NonNullable<PaletteEntry['layers']> = {}
  for (let layer = 1; layer <= working.count; layer++) {
    const sampled = working.samples[layer]
    const kept = entry.layers?.[String(layer)]
    if (sampled) layers[String(layer)] = hsl(sampled)
    else if (kept) layers[String(layer)] = kept
    else return setMessage(`Layer ${layer} has no colour yet. Sample it, or lower the layer count.`, true)
  }
  entry.layers = layers
  if (name && normalizeHex(key) !== WHITE_HEX) entry.name = name
  const ref = filament?.get(key, entry.name ?? name) ?? null
  if (ref) entry.filament = ref
  else delete entry.filament
  palette[key] = entry
  hooks.setPalette(palette)
  savePalette(palette)
  hooks.onChange()
  renderPaletteManager()
  load(key)
  setMessage(`Saved ${entry.name ?? key}.`)
}

/* ---------- photos ---------- */

async function addPhotos(files: Iterable<File>): Promise<void> {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue
    const url = URL.createObjectURL(file)
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      const t = document.createElement('canvas')
      const scale = 96 / Math.max(img.naturalWidth, img.naturalHeight)
      t.width = Math.max(1, Math.round(img.naturalWidth * scale))
      t.height = Math.max(1, Math.round(img.naturalHeight * scale))
      t.getContext('2d')!.drawImage(img, 0, 0, t.width, t.height)
      photos.push({ img, thumb: t.toDataURL('image/jpeg', 0.7) })
      current = photos.length - 1
    } catch {
      setMessage(`${file.name} could not be read as an image.`, true)
    }
    // the decoded image stays usable after its object URL is released
    URL.revokeObjectURL(url)
  }
  if (photos.length && el('calMessage').textContent === NO_PHOTO) setMessage('')
  renderThumbs()
  drawPhoto()
}

function showPhoto(index: number): void {
  if (index < 0 || index >= photos.length) return
  current = index
  renderThumbs()
  drawPhoto()
}

function renderThumbs(): void {
  const strip = el('calThumbs')
  strip.replaceChildren()
  photos.forEach((p, i) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'cal-thumb' + (i === current ? ' active' : '')
    b.title = `Photo ${i + 1}`
    const img = document.createElement('img')
    img.src = p.thumb
    img.alt = ''
    b.append(img)
    b.addEventListener('click', () => showPhoto(i))
    strip.append(b)
  })
  el<HTMLButtonElement>('calPrev').disabled = current <= 0
  el<HTMLButtonElement>('calNext').disabled = current >= photos.length - 1
}

/** Draws the current photo scaled to fit. Samples are read back from this canvas. */
function drawPhoto(): void {
  const canvas = el<HTMLCanvasElement>('calCanvas')
  const viewport = el('calViewport')
  const photo = photos[current]
  el('calEmpty').hidden = !!photo
  canvas.hidden = !photo
  if (!photo) return
  const iw = photo.img.naturalWidth
  const ih = photo.img.naturalHeight
  const scale = Math.min(viewport.clientWidth / iw, viewport.clientHeight / ih, 1)
  if (!(scale > 0)) return
  canvas.width = Math.max(1, Math.floor(iw * scale))
  canvas.height = Math.max(1, Math.floor(ih * scale))
  canvas.getContext('2d', { willReadFrequently: true })!.drawImage(photo.img, 0, 0, canvas.width, canvas.height)
}

/* ---------- eyedropper ---------- */

/** Average colour of the box centred on a canvas pixel, or null outside the photo. */
export function sampleArea(canvas: HTMLCanvasElement, cx: number, cy: number, size: number): string | null {
  const half = size / 2
  const x0 = Math.max(0, Math.floor(cx - half))
  const y0 = Math.max(0, Math.floor(cy - half))
  const x1 = Math.min(canvas.width, Math.ceil(cx + half))
  const y1 = Math.min(canvas.height, Math.ceil(cy + half))
  if (x1 <= x0 || y1 <= y0) return null
  const data = canvas.getContext('2d', { willReadFrequently: true })!.getImageData(x0, y0, x1 - x0, y1 - y0).data
  let r = 0
  let g = 0
  let b = 0
  for (let i = 0; i < data.length; i += 4) {
    r += data[i]!
    g += data[i + 1]!
    b += data[i + 2]!
  }
  const n = data.length / 4
  return '#' + [r, g, b].map((v) => Math.round(v / n).toString(16).padStart(2, '0')).join('')
}

function startEyedropper(layer: number): void {
  if (!photos[current]) return setMessage(NO_PHOTO, true)
  target = layer
  el('calViewport').classList.add('picking')
  setMessage(`Click the layer ${layer} swatch in the photo. Right-click or Esc to stop.`)
  renderRows()
}

function stopEyedropper(): void {
  if (target === null) return
  target = null
  el('calViewport').classList.remove('picking')
  el('calBox').hidden = true
  el('calPreview').hidden = true
  renderRows()
}

/** Pointer position in canvas pixels. */
function canvasPoint(e: MouseEvent): { x: number; y: number } {
  const canvas = el<HTMLCanvasElement>('calCanvas')
  const r = canvas.getBoundingClientRect()
  return { x: ((e.clientX - r.left) * canvas.width) / r.width, y: ((e.clientY - r.top) * canvas.height) / r.height }
}

function onMove(e: MouseEvent): void {
  if (target === null) return
  const vp = el('calViewport').getBoundingClientRect()
  const box = el('calBox')
  box.hidden = false
  box.style.width = box.style.height = `${boxSize}px`
  box.style.left = `${e.clientX - vp.left - boxSize / 2}px`
  box.style.top = `${e.clientY - vp.top - boxSize / 2}px`
  const p = canvasPoint(e)
  const colour = sampleArea(el<HTMLCanvasElement>('calCanvas'), p.x, p.y, boxSize)
  const preview = el('calPreview')
  preview.hidden = !colour
  if (!colour) return
  preview.style.left = `${e.clientX - vp.left + boxSize / 2 + 10}px`
  preview.style.top = `${e.clientY - vp.top - 16}px`
  el('calPreviewSwatch').style.background = colour
  el('calPreviewValue').textContent = colour
}

function onPick(e: MouseEvent): void {
  if (target === null) return
  e.preventDefault()
  const p = canvasPoint(e)
  const colour = sampleArea(el<HTMLCanvasElement>('calCanvas'), p.x, p.y, boxSize)
  if (!colour) return
  const layer = target
  working.samples[layer] = colour
  // carry on with the next layer that has nothing new yet, so a strip is one click per swatch
  let next: number | null = null
  for (let l = layer + 1; l <= working.count; l++) {
    if (!working.samples[l]) {
      next = l
      break
    }
  }
  if (next === null) {
    stopEyedropper()
    setMessage('All layers sampled. Save colour to apply them.')
    renderRows()
  } else {
    target = next
    setMessage(`Layer ${layer} sampled. Now click the layer ${next} swatch.`)
    renderRows()
  }
}

/* ---------- wiring ---------- */

function bind(): void {
  if (bound) return
  bound = true
  const stored = Number(localStorage.getItem(BOX_SIZE_KEY))
  if ([32, 64, 128, 256].includes(stored)) boxSize = stored
  const size = el<HTMLSelectElement>('calBoxSize')
  size.value = String(boxSize)
  size.addEventListener('change', () => {
    boxSize = Number(size.value) || 64
    try {
      localStorage.setItem(BOX_SIZE_KEY, String(boxSize))
    } catch {
      /* ignore */
    }
  })

  const file = el<HTMLInputElement>('calFile')
  el('calUpload').addEventListener('click', () => file.click())
  file.addEventListener('change', () => {
    void addPhotos([...(file.files ?? [])])
    file.value = ''
  })
  const viewport = el('calViewport')
  viewport.addEventListener('dragover', (e) => e.preventDefault())
  viewport.addEventListener('drop', (e) => {
    e.preventDefault()
    void addPhotos([...(e.dataTransfer?.files ?? [])])
  })
  viewport.addEventListener('mousemove', onMove)
  viewport.addEventListener('mouseleave', () => {
    el('calBox').hidden = true
    el('calPreview').hidden = true
  })
  viewport.addEventListener('click', onPick)
  viewport.addEventListener('contextmenu', (e) => {
    if (target === null) return
    e.preventDefault()
    stopEyedropper()
    setMessage('')
  })
  el('calPrev').addEventListener('click', () => showPhoto(current - 1))
  el('calNext').addEventListener('click', () => showPhoto(current + 1))

  el<HTMLSelectElement>('calColor').addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value
    load(v === NEW ? null : v)
  })
  // Choosing a catalog colour for a new entry offers its name and official hex as a start.
  filament = mountFilamentPicker(el('calFilament'), (ref) => {
    if (working.key !== null) return
    const name = el<HTMLInputElement>('calName')
    const hex = el<HTMLInputElement>('calHex')
    if (!name.value.trim()) name.value = working.name = `${ref.color} [${ref.line}]`
    if (!/^#[0-9A-Fa-f]{6}$/.test(hex.value.trim())) hex.value = working.hex = ref.hex
  })
  el<HTMLInputElement>('calName').addEventListener('input', (e) => (working.name = (e.target as HTMLInputElement).value))
  el<HTMLInputElement>('calHex').addEventListener('input', (e) => (working.hex = (e.target as HTMLInputElement).value))
  el<HTMLInputElement>('calLayers').addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement
    working.count = Math.min(MAX_LAYERS, Math.max(1, Math.round(Number(input.value)) || 1))
    input.value = String(working.count)
    for (const k of Object.keys(working.samples)) if (Number(k) > working.count) delete working.samples[Number(k)]
    if (target !== null && target > working.count) stopEyedropper()
    renderRows()
  })
  el('calSave').addEventListener('click', save)

  window.addEventListener('resize', () => {
    if (isOpen()) drawPhoto()
  })
  document.addEventListener('keydown', (e) => {
    if (!isOpen()) return
    if (e.key === 'Escape') {
      if (target !== null) {
        stopEyedropper()
        setMessage('')
      } else closeCalibrate()
      e.stopPropagation()
      return
    }
    const tag = (document.activeElement?.tagName ?? '').toLowerCase()
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return
    if (e.key === 'ArrowLeft') showPhoto(current - 1)
    if (e.key === 'ArrowRight') showPhoto(current + 1)
  })
}
