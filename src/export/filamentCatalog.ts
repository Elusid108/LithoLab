/**
 * Which real filament a palette colour is: brand, product line and colour, apart from the
 * calibrated hex LithoLab uses for its own maths. A slicer project is written from this, so the
 * slicer can show the filament as the maker's own colour.
 *
 * The catalog is plain data, one entry per brand. Bambu Lab's colours come from Bambu Studio's own
 * table (see scripts/buildBambuColors.mjs). A filament does not have to be in the catalog: any
 * brand, line and colour can be typed in, and then only its hex is passed on.
 */
import bambuColors from './data/bambuColors.json' with { type: 'json' }

export interface FilamentRef {
  /** e.g. "Bambu Lab", "Polymaker". */
  brand: string
  /** Product line, e.g. "PLA Matte". */
  line: string
  /** The maker's colour name, e.g. "Sakura Pink". */
  color: string
  /** #RRGGBB the slicer should show: the maker's official hex for catalog colours. */
  hex: string
  /** The id a slicer knows the line by (Bambu Studio's filament id, e.g. "GFA01"), if any. */
  slicerId?: string
}

export interface CatalogLine {
  name: string
  slicerId?: string
  colors: { name: string; hex: string }[]
}

export interface CatalogBrand {
  name: string
  lines: CatalogLine[]
}

export const BAMBU = 'Bambu Lab'

/** Lines people print lithophanes with come first in the pickers. */
const FIRST = ['PLA Basic', 'PLA Matte']

const bambuLines: CatalogLine[] = Object.entries(bambuColors as unknown as Record<string, { id: string; colors: [string, string][] }>)
  .map(([name, l]) => ({ name, slicerId: l.id, colors: l.colors.map(([n, hex]) => ({ name: n, hex })) }))
  .sort((a, b) => {
    const ia = FIRST.indexOf(a.name)
    const ib = FIRST.indexOf(b.name)
    return (ia < 0 ? FIRST.length : ia) - (ib < 0 ? FIRST.length : ib) || a.name.localeCompare(b.name)
  })

/** Brands with a built-in colour list. Add a brand here; nothing else needs to change. */
export const CATALOG: CatalogBrand[] = [{ name: BAMBU, lines: bambuLines }]

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
const isHex = (v: unknown): v is string => typeof v === 'string' && /^#[0-9A-Fa-f]{6}$/.test(v)

export function catalogBrand(brand: string): CatalogBrand | undefined {
  return CATALOG.find((b) => same(b.name, brand))
}

export function catalogLine(brand: string, line: string): CatalogLine | undefined {
  return catalogBrand(brand)?.lines.find((l) => same(l.name, line))
}

/** The catalog's entry for a colour, as a filament. */
export function catalogFilament(brand: string, line: string, color: string): FilamentRef | null {
  const b = catalogBrand(brand)
  const l = b?.lines.find((x) => same(x.name, line))
  const c = l?.colors.find((x) => same(x.name, color))
  if (!b || !l || !c) return null
  return { brand: b.name, line: l.name, color: c.name, hex: c.hex, ...(l.slicerId ? { slicerId: l.slicerId } : {}) }
}

/** A filament stored with a palette entry, if it is well formed. */
function stored(v: unknown, fallbackHex: string): FilamentRef | null {
  if (!v || typeof v !== 'object') return null
  const f = v as Record<string, unknown>
  if (typeof f.brand !== 'string' || !f.brand.trim()) return null
  const line = typeof f.line === 'string' ? f.line.trim() : ''
  const color = typeof f.color === 'string' ? f.color.trim() : ''
  // A catalog colour always takes the catalog's current hex and id.
  const known = catalogFilament(f.brand, line, color)
  if (known) return known
  const hex = isHex(f.hex) ? f.hex.toUpperCase() : isHex(fallbackHex) ? fallbackHex.toUpperCase() : null
  if (!hex) return null
  return {
    brand: f.brand.trim(),
    line,
    color,
    hex,
    ...(typeof f.slicerId === 'string' && f.slicerId ? { slicerId: f.slicerId } : {}),
  }
}

/**
 * Reads a filament out of a LithoLab colour name such as "Matte Sakura Pink [PLA Matte]": the line
 * is in the brackets, the colour in front (with or without the line's last word, here "Matte").
 * When the name is not a catalog colour but the hex is one of that line's, the hex decides, so
 * "White [PLA Basic]" (#FFFFFF) is Jade White.
 */
function fromName(name: string, hex: string): FilamentRef | null {
  const m = /^(.*?)\s*\[([^\]]+)\]\s*$/.exec(name)
  if (!m) return null
  const color = m[1]!.trim()
  for (const brand of CATALOG) {
    const line = brand.lines.find((l) => same(l.name, m[2]!))
    if (!line) continue
    const lastWord = line.name.split(/\s+/).pop() ?? ''
    const bare = color.replace(new RegExp(`^${lastWord}\\s+`, 'i'), '')
    const hit =
      line.colors.find((c) => same(c.name, color)) ??
      line.colors.find((c) => same(c.name, bare)) ??
      line.colors.find((c) => same(c.hex, hex))
    if (hit) return catalogFilament(brand.name, line.name, hit.name)
  }
  return null
}

/**
 * The filament a palette colour stands for: the one saved with it, else the one its name spells
 * out, else none (the colour is then exported by its palette hex alone).
 */
export function resolveFilament(entry: { name?: string; filament?: unknown } | undefined, hex: string): FilamentRef | null {
  if (!entry) return null
  return stored(entry.filament, hex) ?? fromName(entry.name ?? '', hex)
}

/** "Bambu Lab PLA Matte Sakura Pink" */
export function filamentLabel(f: FilamentRef): string {
  return [f.brand, f.line, f.color].filter(Boolean).join(' ')
}
