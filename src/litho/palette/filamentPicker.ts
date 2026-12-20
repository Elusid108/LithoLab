/**
 * The "Filament" rows of the palette dialogs: which real filament a colour is. A brand with a
 * built-in colour list (Bambu Lab) offers its lines and colours; any other brand is typed in.
 */
import { CATALOG, catalogBrand, catalogFilament, type FilamentRef } from '../../export/filamentCatalog'

const NONE = ''
const OTHER = '__other__'

export interface FilamentPicker {
  /** Shows a filament, or "not specified" for null. */
  set(ref: FilamentRef | null): void
  /** The chosen filament. `hex` and `name` describe the colour when the brand has no colour list. */
  get(hex: string, name: string): FilamentRef | null
}

/**
 * Builds the picker inside `host`. `onPick` runs when a colour is chosen from a brand's list, so
 * the dialog can offer its name and hex.
 */
export function mountFilamentPicker(host: HTMLElement, onPick?: (ref: FilamentRef) => void): FilamentPicker {
  host.replaceChildren()
  host.classList.add('filament-picker')

  const field = (label: string, control: HTMLElement): HTMLLabelElement => {
    const l = document.createElement('label')
    l.className = 'cal-field'
    l.append(label, control)
    return l
  }
  const select = (): HTMLSelectElement => {
    const s = document.createElement('select')
    s.className = 'text-input'
    return s
  }
  const input = (placeholder: string): HTMLInputElement => {
    const i = document.createElement('input')
    i.type = 'text'
    i.className = 'text-input'
    i.placeholder = placeholder
    return i
  }
  const option = (value: string, text: string): HTMLOptionElement => {
    const o = document.createElement('option')
    o.value = value
    o.textContent = text
    return o
  }

  const brand = select()
  brand.append(option(NONE, 'Not specified'), ...CATALOG.map((b) => option(b.name, b.name)), option(OTHER, 'Other brand…'))
  const line = select()
  const color = select()
  const swatch = document.createElement('span')
  swatch.className = 'filament-picker-swatch'
  const brandText = input('Brand, e.g. Polymaker')
  const lineText = input('Type, e.g. PolyTerra PLA')

  const colorWrap = document.createElement('span')
  colorWrap.className = 'filament-picker-color'
  colorWrap.append(swatch, color)

  const brandField = field('Filament brand', brand)
  const listRow = document.createElement('div')
  listRow.className = 'cal-field-row'
  listRow.append(field('Type', line), field('Colour', colorWrap))
  const otherRow = document.createElement('div')
  otherRow.className = 'cal-field-row'
  otherRow.append(field('Brand', brandText), field('Type', lineText))
  host.append(brandField, listRow, otherRow)

  const fillLines = (): void => {
    line.replaceChildren(...(catalogBrand(brand.value)?.lines ?? []).map((l) => option(l.name, l.name)))
  }
  const fillColors = (): void => {
    const l = catalogBrand(brand.value)?.lines.find((x) => x.name === line.value)
    color.replaceChildren(option(NONE, 'Choose…'), ...(l?.colors ?? []).map((c) => option(c.name, `${c.name}  ${c.hex}`)))
  }
  const show = (): void => {
    const listed = catalogBrand(brand.value) !== undefined
    listRow.hidden = !listed
    otherRow.hidden = brand.value !== OTHER
    const picked = listed ? catalogFilament(brand.value, line.value, color.value) : null
    swatch.style.background = picked ? picked.hex : 'transparent'
    swatch.classList.toggle('empty', !picked)
  }

  brand.addEventListener('change', () => {
    fillLines()
    fillColors()
    show()
  })
  line.addEventListener('change', () => {
    fillColors()
    show()
  })
  color.addEventListener('change', () => {
    show()
    const picked = catalogFilament(brand.value, line.value, color.value)
    if (picked) onPick?.(picked)
  })

  const set = (ref: FilamentRef | null): void => {
    brandText.value = ''
    lineText.value = ''
    const known = ref ? catalogFilament(ref.brand, ref.line, ref.color) : null
    if (known) {
      brand.value = known.brand
      fillLines()
      line.value = known.line
      fillColors()
      color.value = known.color
    } else if (ref) {
      brand.value = OTHER
      brandText.value = ref.brand
      lineText.value = ref.line
    } else {
      brand.value = NONE
    }
    if (!known) {
      fillLines()
      fillColors()
    }
    show()
  }

  const get = (hex: string, name: string): FilamentRef | null => {
    if (brand.value === NONE) return null
    if (brand.value === OTHER) {
      const b = brandText.value.trim()
      if (!b) return null
      return { brand: b, line: lineText.value.trim(), color: name.trim(), hex: hex.toUpperCase() }
    }
    return catalogFilament(brand.value, line.value, color.value)
  }

  set(null)
  return { set, get }
}
