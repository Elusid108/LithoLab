/**
 * Writes a Bambu Studio project (.3mf): several plates, per-part filaments, filament colours and
 * print settings, so the file opens ready to slice.
 *
 * The layout copies what Bambu Studio itself saves (3MF core + production extension, one model
 * file per object, `Metadata/model_settings.config` for parts and plates, and
 * `Metadata/project_settings.config` for the printer, process and filament presets). The
 * Application tag must start with "BambuStudio-": without it Bambu Studio treats the file as a
 * plain third-party model and ignores the plates and every setting.
 *
 * The printer, process and filament settings are not shipped with LithoLab. They come from a
 * template: any project the user saved from their own Bambu Studio, with the printer, process and
 * filaments they print lithophanes with (see `readBambuTemplate`). The export keeps those settings
 * and only rebuilds the filament list and the few values LithoLab knows better.
 */
import JSZip from 'jszip'
import { FILAMENT_KEYS } from './filamentKeys.ts'
import type { FilamentRef } from './filamentCatalog.ts'

export interface Part {
  name: string
  /** Triangle soup: 9 floats per triangle, millimetres. */
  positions: Float32Array
  /** 1-based filament slot. */
  filament: number
}

export interface PrintObject {
  name: string
  parts: Part[]
  /** Per-object process overrides, e.g. { layer_height: '0.05' }. */
  settings?: Record<string, string>
}

export interface Plate {
  name: string
  objects: PrintObject[]
}

export type FilamentKind = 'basic' | 'matte'

export interface Filament {
  /** #RRGGBB the slicer shows: the maker's official hex when the filament is known. */
  color: string
  kind: FilamentKind
  /** What to call it, e.g. "Bambu Lab PLA Matte Sakura Pink". */
  name?: string
  brand?: string
  /** Product line, e.g. "PLA Matte". */
  line?: string
  /** Bambu Studio's filament id for the line, e.g. "GFA01". */
  slicerId?: string
}

/** Settings read from a project saved by Bambu Studio (its Metadata/project_settings.config). */
export interface BambuTemplate {
  settings: Record<string, unknown>
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])

/** Reads the settings out of a Bambu Studio project (.3mf) so it can serve as the export template. */
export async function readBambuTemplate(file: ArrayBuffer | Uint8Array | Blob): Promise<BambuTemplate> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(file)
  } catch {
    throw new Error('This is not a .3mf file.')
  }
  const entry = zip.file('Metadata/project_settings.config')
  if (!entry) throw new Error('This .3mf has no project settings. Save it from Bambu Studio with File > Save Project.')
  let settings: unknown
  try {
    settings = JSON.parse(await entry.async('string'))
  } catch {
    throw new Error('The project settings in this .3mf could not be read.')
  }
  return checkBambuTemplate({ settings: settings as Record<string, unknown> })
}

/** Throws unless the template has what the export needs: a printer, a process and a filament. */
export function checkBambuTemplate(t: BambuTemplate): BambuTemplate {
  const s = t?.settings
  if (!s || typeof s !== 'object') throw new Error('The template has no settings.')
  if (typeof s.printer_settings_id !== 'string' || typeof s.print_settings_id !== 'string') {
    throw new Error('The template names no printer or process.')
  }
  if (strings(s.filament_settings_id).length === 0) throw new Error('The template has no filament.')
  if (!Array.isArray(s.printable_area)) throw new Error('The template has no bed size.')
  return t
}

/** What a template was made with, for showing to the user. */
export function describeBambuTemplate(t: BambuTemplate): { printer: string; process: string; filaments: string[] } {
  return {
    printer: String(t.settings.printer_settings_id),
    process: String(t.settings.print_settings_id),
    filaments: [...new Set(strings(t.settings.filament_settings_id))],
  }
}

export interface TemplateMatch {
  /** Which of the template's filaments stands in for this one (0-based). */
  index: number
  /** That filament's preset name. */
  preset: string
  /** False when the template has no preset for this filament's line, so a stand-in is used. */
  exact: boolean
}

/**
 * Picks the template filament a filament is written with: the one with the same filament id, else
 * the one whose preset is named after the same brand and line, else the same line, else any
 * preset of the same finish (matte or not).
 */
function templateFilament(s: Record<string, unknown>, f: Filament): TemplateMatch {
  const ids = strings(s.filament_settings_id)
  const fids = strings(s.filament_ids)
  const vendors = strings(s.filament_vendor)
  const at = (index: number, exact: boolean): TemplateMatch => ({ index, preset: ids[index] ?? '', exact })
  const has = (id: string, part: string): boolean => id.toLowerCase().includes(part.trim().toLowerCase())
  if (f.slicerId && fids.length === ids.length) {
    const i = fids.indexOf(f.slicerId)
    if (i >= 0) return at(i, true)
  }
  if (f.line) {
    const line = f.line
    // "Bambu PLA Matte @BBL X1C": the line, after the brand's first word
    const brandWord = f.brand?.trim().split(/\s+/)[0] ?? ''
    const ofBrand = (id: string, i: number): boolean =>
      brandWord !== '' && (has(id, brandWord) || (vendors[i] ?? '').toLowerCase() === f.brand!.trim().toLowerCase())
    let i = ids.findIndex((id, k) => has(id, line) && ofBrand(id, k))
    if (i >= 0) return at(i, true)
    i = ids.findIndex((id) => has(id, line))
    // The right line from another maker: fine, unless the slicer must know the filament by its id.
    if (i >= 0) return at(i, !f.slicerId)
  }
  const matte = (id: string): boolean => /matte/i.test(id)
  const i = ids.findIndex((id) => (f.kind === 'matte' ? matte(id) : !matte(id)))
  return at(i < 0 ? 0 : i, !f.line && !f.slicerId)
}

/** For every filament, the template preset it will be written with. */
export function matchTemplateFilaments(template: BambuTemplate, filaments: Filament[]): TemplateMatch[] {
  return filaments.map((f) => templateFilament(template.settings, f))
}

export interface BuildOptions {
  title: string
  template: BambuTemplate
  filaments: Filament[]
  /** Project-wide process settings changed from the system preset, e.g. { layer_height: '0.05' }. */
  processOverrides?: Record<string, string>
  /** Build plate type as Bambu Studio names it, e.g. 'High Temp Plate' (smooth PEI), 'Textured PEI Plate'. */
  bedType?: string
}

export interface BuildResult {
  blob: Blob
  /** Names of objects larger than the bed. */
  oversize: string[]
  bed: { width: number; depth: number }
}

/** Bambu Studio lays plates out in a grid, with a gap of 1/5 of the bed between them. */
const PLATE_GAP = 1 / 5

export function plateColumns(count: number): number {
  const v = Math.sqrt(count)
  const r = Math.round(v)
  return Math.max(1, v > r ? r + 1 : r)
}

export function plateOrigin(index: number, count: number, bed: { width: number; depth: number }): { x: number; y: number } {
  const cols = plateColumns(count)
  return {
    x: (index % cols) * bed.width * (1 + PLATE_GAP),
    y: -Math.floor(index / cols) * bed.depth * (1 + PLATE_GAP),
  }
}

/** Reads a binary STL into a triangle soup. */
export function parseBinaryStl(buf: ArrayBuffer): Float32Array {
  const view = new DataView(buf)
  const count = view.getUint32(80, true)
  if (84 + count * 50 > buf.byteLength) throw new Error('STL file is truncated')
  const out = new Float32Array(count * 9)
  let o = 84
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < 9; k++) out[t * 9 + k] = view.getFloat32(o + 12 + k * 4, true)
    o += 50
  }
  return out
}

/** Turns a mesh upside down (half a turn about the X axis), so its top face ends up on the bed. */
export function flipFaceDown(pos: Float32Array): Float32Array {
  const out = new Float32Array(pos.length)
  for (let i = 0; i + 2 < pos.length; i += 3) {
    out[i] = pos[i]!
    out[i + 1] = -pos[i + 1]!
    out[i + 2] = -pos[i + 2]!
  }
  return out
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const num = (n: number): string => {
  const s = n.toFixed(5)
  const t = s.replace(/0+$/, '').replace(/\.$/, '')
  return t === '-0' ? '0' : t
}

const uuid = (prefix: number, tail: string): string => `${prefix.toString(16).padStart(8, '0')}-${tail}`

export interface Bounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
}

function boundsOf(parts: Part[]): Bounds {
  const b: Bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity }
  for (const p of parts) {
    const a = p.positions
    for (let i = 0; i + 2 < a.length; i += 3) {
      const x = a[i]!
      const y = a[i + 1]!
      const z = a[i + 2]!
      if (x < b.minX) b.minX = x
      if (x > b.maxX) b.maxX = x
      if (y < b.minY) b.minY = y
      if (y > b.maxY) b.maxY = y
      if (z < b.minZ) b.minZ = z
    }
  }
  return b
}

/** Indexed mesh XML, with the object's centre-bottom moved to the origin. */
function meshXml(pos: Float32Array, dx: number, dy: number, dz: number): { xml: string; faces: number } {
  const index = new Map<string, number>()
  const v: string[] = []
  const t: string[] = []
  const idOf = (x: number, y: number, z: number): number => {
    const key = `${x},${y},${z}`
    let i = index.get(key)
    if (i === undefined) {
      i = index.size
      index.set(key, i)
      v.push(`     <vertex x="${num(x - dx)}" y="${num(y - dy)}" z="${num(z - dz)}"/>`)
    }
    return i
  }
  for (let o = 0; o + 8 < pos.length; o += 9) {
    const a = idOf(pos[o]!, pos[o + 1]!, pos[o + 2]!)
    const b = idOf(pos[o + 3]!, pos[o + 4]!, pos[o + 5]!)
    const c = idOf(pos[o + 6]!, pos[o + 7]!, pos[o + 8]!)
    if (a === b || b === c || a === c) continue
    t.push(`     <triangle v1="${a}" v2="${b}" v3="${c}"/>`)
  }
  return {
    xml: `   <mesh>\n    <vertices>\n${v.join('\n')}\n    </vertices>\n    <triangles>\n${t.join('\n')}\n    </triangles>\n   </mesh>`,
    faces: t.length,
  }
}

const MODEL_NS =
  'unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p"'
const REL_MODEL = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel'
const IDENTITY_4X4 = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1'

/** project_settings.config: the template with its per-filament arrays rebuilt for `filaments`. */
export function projectSettings(
  template: BambuTemplate,
  filaments: Filament[],
  processOverrides: Record<string, string> = {},
): Record<string, unknown> {
  const s: Record<string, unknown> = structuredClone(template.settings)
  const ids = strings(s.filament_settings_id)
  const count = ids.length // filaments in the template
  const n = filaments.length
  const from = filaments.map((f) => templateFilament(s, f).index)
  // Per-filament settings: the known ones, plus any filament_* array of a matching length.
  const keys = new Set(FILAMENT_KEYS)
  for (const [key, v] of Object.entries(s)) {
    if (key.startsWith('filament_') && Array.isArray(v) && (v.length === count || v.length === count * 2)) keys.add(key)
  }
  for (const key of keys) {
    const src = s[key]
    if (!Array.isArray(src) || src.length === 0 || src.length % count !== 0) continue
    const stride = src.length / count // 1, or 2 where every filament has a value per nozzle variant
    const out: unknown[] = []
    filaments.forEach((_, i) => {
      for (let k = 0; k < stride; k++) out.push(key === 'filament_self_index' ? String(i + 1) : src[from[i]! * stride + k])
    })
    s[key] = out
  }
  s.filament_colour = filaments.map((f) => f.color.toUpperCase())
  s.filament_map = filaments.map(() => '1')
  const flush: string[] = []
  for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) flush.push(a === b ? '0' : '280')
  s.flush_volumes_matrix = flush
  s.flush_volumes_vector = Array.from({ length: n * 2 }, () => '140')
  // Only settings that really differ from the template are declared as changed, on top of what
  // the template already declares as changed from its own presets.
  const changed = Object.keys(processOverrides).filter((k) => s[k] !== processOverrides[k])
  for (const k of changed) s[k] = processOverrides[k]
  // These two lists hold one entry for the process, one per filament, one for the printer.
  const regroup = (key: string, process: (was: string) => string): void => {
    const was = strings(s[key])
    const ok = was.length === count + 2
    s[key] = [process(ok ? was[0]! : ''), ...from.map((i) => (ok ? was[i + 1]! : '')), ok ? was[count + 1]! : '']
  }
  regroup('different_settings_to_system', (was) => [...new Set([...was.split(';').filter(Boolean), ...changed])].join(';'))
  regroup('inherits_group', (was) => was)
  return s
}

function bedOf(settings: Record<string, unknown>): { width: number; depth: number } {
  const area = settings.printable_area
  let w = 0
  let d = 0
  if (Array.isArray(area)) {
    for (const p of area) {
      const [x, y] = String(p).split('x').map(Number)
      if (x! > w) w = x!
      if (y! > d) d = y!
    }
  }
  return { width: w || 256, depth: d || 256 }
}

const first = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v)

/** Clearances around the prime tower and to the bed edge. */
const TOWER_GAP = 10
const TOWER_BRIM = 4
const EDGE = 4
/** X1 / P1 beds keep a front-left corner (18 x 28 mm) free for the filament cutter. */
const LEFT_MARGIN = 20
const CUTTER_DEPTH = 30

export interface TowerSize {
  /** Size along X, mm. */
  w: number
  /** Size along Y, mm. */
  d: number
}

/**
 * Footprint Bambu Studio gives the prime tower, estimated a little on the large side. A plain
 * tower (no rib wall) is `prime_tower_width` wide and grows along Y with every filament and with
 * thinner layers: at 0.05 mm layers and 8 filaments it is about 35 x 200 mm. A rib-wall tower is
 * roughly square.
 */
export function towerSize(settings: Record<string, unknown>, filamentCount: number, bedDepth: number): TowerSize {
  if (String(settings.prime_tower_rib_wall ?? '1') === '1') return { w: 70, d: 70 }
  const width = Number(settings.prime_tower_width) || 35
  const layer = Number(settings.layer_height) || 0.2
  const volumes = Array.isArray(settings.filament_prime_volume) ? settings.filament_prime_volume.map(Number) : []
  const volume = Math.max(45, ...volumes.filter((v) => Number.isFinite(v)))
  const depth = (volume * filamentCount) / (layer * width)
  return { w: width, d: Math.min(Math.max(depth, width), bedDepth - 2 * EDGE - 2 * TOWER_BRIM) }
}

/**
 * Where an object's centre goes on its plate. Single-colour objects are centred. Multi-colour
 * objects need a prime tower: it goes to the right of the object (or behind it), and the object
 * slides left when that is the only way to make room. The tower always stays on the plate.
 */
export function placeOnPlate(
  b: Bounds,
  bed: { width: number; depth: number },
  tower?: TowerSize,
): { cx: number; cy: number; tower?: { x: number; y: number } } {
  const w = b.maxX - b.minX
  const d = b.maxY - b.minY
  const centre = { cx: bed.width / 2, cy: bed.depth / 2 }
  if (!tower) return centre
  // room the tower takes with its brim, and where its front-left corner may sit
  const tw = tower.w + 2 * TOWER_BRIM
  const td = tower.d + 2 * TOWER_BRIM
  const clampX = (x: number): number => Math.max(EDGE, Math.min(bed.width - EDGE - tw, x)) + TOWER_BRIM
  const clampY = (y: number): number => Math.max(EDGE, Math.min(bed.depth - EDGE - td, y)) + TOWER_BRIM
  const midY = clampY(bed.depth / 2 - td / 2)
  const needX = TOWER_GAP + tw + EDGE
  if (bed.width / 2 + w / 2 + needX <= bed.width) {
    return { ...centre, tower: { x: bed.width / 2 + w / 2 + TOWER_GAP + TOWER_BRIM, y: midY } }
  }
  if (bed.depth / 2 + d / 2 + TOWER_GAP + td + EDGE <= bed.depth) {
    return { ...centre, tower: { x: clampX(bed.width / 2 - tw / 2), y: bed.depth / 2 + d / 2 + TOWER_GAP + TOWER_BRIM } }
  }
  // Slide left. Hugging the left edge is fine as long as the object stays behind the cutter area.
  const cyClear = Math.max(bed.depth / 2, CUTTER_DEPTH + d / 2)
  const hugs = cyClear + d / 2 <= bed.depth - EDGE
  const left = hugs ? EDGE : LEFT_MARGIN
  if (left + w + needX <= bed.width) {
    return { cx: left + w / 2, cy: hugs ? cyClear : bed.depth / 2, tower: { x: left + w + TOWER_GAP + TOWER_BRIM, y: midY } }
  }
  return centre // no room: Bambu Studio flags the tower and the user moves it
}

export async function buildBambuProject(platesIn: Plate[], opts: BuildOptions): Promise<BuildResult> {
  const plates = platesIn
    .map((p) => ({
      ...p,
      objects: p.objects
        .map((o) => ({ ...o, parts: o.parts.filter((x) => x.positions.length >= 9) }))
        .filter((o) => o.parts.length > 0),
    }))
    .filter((p) => p.objects.length > 0)
  if (plates.length === 0) throw new Error('Nothing to export.')
  if (opts.filaments.length === 0) throw new Error('No filaments given.')

  const settings = projectSettings(opts.template, opts.filaments, opts.processOverrides)
  if (opts.bedType) settings.curr_bed_type = opts.bedType
  const bed = bedOf(settings)
  const version = String(settings.version ?? '02.00.00.00')

  const zip = new JSZip()
  const add = (path: string, text: string): void => {
    zip.file(path, text, { createFolders: false })
  }

  // Prime tower position per plate (plate-local millimetres); the preset default unless moved.
  const towerDefault = { x: Number(first(settings.wipe_tower_x)) || 15, y: Number(first(settings.wipe_tower_y)) || 220 }
  const tower = plates.map(() => towerDefault)

  let nextId = 1
  let objectIndex = 0
  const rootObjects: string[] = []
  const buildItems: string[] = []
  const objectConfigs: string[] = []
  const plateConfigs: string[] = []
  const modelRels: string[] = []
  const cutInfo: string[] = []
  const oversize: string[] = []

  plates.forEach((plate, plateIdx) => {
    const origin = plateOrigin(plateIdx, plates.length, bed)
    const instances: string[] = []
    for (const obj of plate.objects) {
      objectIndex++
      const b = boundsOf(obj.parts)
      if (b.maxX - b.minX > bed.width || b.maxY - b.minY > bed.depth) oversize.push(obj.name)
      const cx = (b.minX + b.maxX) / 2
      const cy = (b.minY + b.maxY) / 2

      const path = `3D/Objects/object_${objectIndex}.model`
      const meshObjects: string[] = []
      const components: string[] = []
      const partConfigs: string[] = []
      let faces = 0
      obj.parts.forEach((part, partIdx) => {
        const id = nextId++
        const m = meshXml(part.positions, cx, cy, b.minZ)
        faces += m.faces
        meshObjects.push(
          `  <object id="${id}" p:UUID="${uuid(objectIndex * 0x10000 + partIdx, '81cb-4c03-9d28-80fed5dfa1dc')}" type="model">\n${m.xml}\n  </object>`,
        )
        components.push(
          `    <component p:path="/${path}" objectid="${id}" p:UUID="${uuid(objectIndex * 0x10000 + partIdx, 'b206-40ff-9872-83e8017abed1')}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>`,
        )
        partConfigs.push(
          `    <part id="${id}" subtype="normal_part">\n` +
            `      <metadata key="name" value="${esc(part.name)}"/>\n` +
            `      <metadata key="matrix" value="${IDENTITY_4X4}"/>\n` +
            `      <metadata key="extruder" value="${part.filament}"/>\n` +
            `      <mesh_stat face_count="${m.faces}" edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>\n` +
            `    </part>`,
        )
      })
      add(
        path,
        `<?xml version="1.0" encoding="UTF-8"?>\n<model ${MODEL_NS}>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <resources>\n${meshObjects.join('\n')}\n </resources>\n <build/>\n</model>\n`,
      )
      modelRels.push(` <Relationship Target="/${path}" Id="rel-${objectIndex}" Type="${REL_MODEL}"/>`)

      const objId = nextId++
      rootObjects.push(
        `  <object id="${objId}" p:UUID="${uuid(objectIndex, '61cb-4c03-9d28-80fed5dfa1dc')}" type="model">\n   <components>\n${components.join('\n')}\n   </components>\n  </object>`,
      )
      const used = new Set(obj.parts.map((x) => x.filament)).size
      const place = placeOnPlate(b, bed, used > 1 ? towerSize(settings, used, bed.depth) : undefined)
      if (place.tower) tower[plateIdx] = place.tower
      const tx = origin.x + place.cx
      const ty = origin.y + place.cy
      buildItems.push(
        `  <item objectid="${objId}" p:UUID="${uuid(objId, 'b1ec-4553-aec9-835e5b724bb4')}" transform="1 0 0 0 1 0 0 0 1 ${num(tx)} ${num(ty)} 0" printable="1"/>`,
      )
      const extra = Object.entries(obj.settings ?? {})
        .map(([k, v]) => `    <metadata key="${esc(k)}" value="${esc(v)}"/>\n`)
        .join('')
      objectConfigs.push(
        `  <object id="${objId}">\n` +
          `    <metadata key="name" value="${esc(obj.name)}"/>\n` +
          `    <metadata key="extruder" value="${obj.parts[0]!.filament}"/>\n` +
          extra +
          `    <metadata face_count="${faces}"/>\n` +
          partConfigs.join('\n') +
          `\n  </object>`,
      )
      instances.push(
        `    <model_instance>\n      <metadata key="object_id" value="${objId}"/>\n      <metadata key="instance_id" value="0"/>\n      <metadata key="identify_id" value="${100 + objId}"/>\n    </model_instance>`,
      )
      cutInfo.push(` <object id="${objectIndex}">\n  <cut_id id="0" check_sum="1" connectors_cnt="0"/>\n </object>`)
    }
    plateConfigs.push(
      `  <plate>\n` +
        `    <metadata key="plater_id" value="${plateIdx + 1}"/>\n` +
        `    <metadata key="plater_name" value="${esc(plate.name)}"/>\n` +
        `    <metadata key="locked" value="false"/>\n` +
        `    <metadata key="filament_map_mode" value="Auto For Flush"/>\n` +
        `${instances.join('\n')}\n  </plate>`,
    )
  })

  const date = new Date().toISOString().slice(0, 10)
  const meta = (name: string, value = ''): string => ` <metadata name="${name}">${esc(value)}</metadata>\n`
  add(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n <Default Extension="png" ContentType="image/png"/>\n <Default Extension="gcode" ContentType="text/x.gcode"/>\n</Types>`,
  )
  add(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="${REL_MODEL}"/>\n</Relationships>`,
  )
  add(
    '3D/3dmodel.model',
    `<?xml version="1.0" encoding="UTF-8"?>\n<model ${MODEL_NS}>\n` +
      meta('Application', `BambuStudio-${version}`) +
      meta('BambuStudio:3mfVersion', '1') +
      meta('Copyright') +
      meta('CreationDate', date) +
      meta('Description') +
      meta('Designer') +
      meta('DesignerCover') +
      meta('DesignerUserId') +
      meta('License') +
      meta('ModificationDate', date) +
      meta('Origin') +
      meta('ProfileCover') +
      meta('ProfileDescription') +
      meta('ProfileTitle') +
      meta('Title', opts.title) +
      ` <resources>\n${rootObjects.join('\n')}\n </resources>\n` +
      ` <build p:UUID="2c7c17d8-22b5-4d84-8835-1976022ea369">\n${buildItems.join('\n')}\n </build>\n</model>\n`,
  )
  add(
    '3D/_rels/3dmodel.model.rels',
    `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n${modelRels.join('\n')}\n</Relationships>`,
  )
  add(
    'Metadata/model_settings.config',
    `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${objectConfigs.join('\n')}\n${plateConfigs.join('\n')}\n  <assemble>\n  </assemble>\n</config>\n`,
  )
  settings.wipe_tower_x = tower.map((t) => num(t.x))
  settings.wipe_tower_y = tower.map((t) => num(t.y))
  add('Metadata/project_settings.config', JSON.stringify(settings, null, 4))
  add(
    'Metadata/slice_info.config',
    `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <header>\n    <header_item key="X-BBL-Client-Type" value="slicer"/>\n    <header_item key="X-BBL-Client-Version" value="${esc(version)}"/>\n  </header>\n</config>\n`,
  )
  add('Metadata/cut_information.xml', `<?xml version="1.0" encoding="utf-8"?>\n<objects>\n${cutInfo.join('\n')}\n</objects>\n`)
  const seq: Record<string, unknown> = {}
  plates.forEach((_, i) => {
    seq[`plate_${i + 1}`] = { nozzle_sequence: [], optimal_assignment: [], sequence: [] }
  })
  add('Metadata/filament_sequence.json', JSON.stringify(seq))

  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } })
  return { blob, oversize, bed }
}

/* ---------- plain 3MF, for any slicer ---------- */

/** Gap between objects laid out in a row, mm. */
const ROW_GAP = 10

/**
 * Writes a plain 3MF (core specification only): every object keeps its parts, and every part
 * names its filament and colour as a base material. It carries no printer or print settings, so
 * any slicer opens it. Objects sit side by side in a row.
 */
export async function buildPlain3mf(platesIn: Plate[], filaments: Filament[], title: string): Promise<Blob> {
  const objects = platesIn.flatMap((p) => p.objects).map((o) => ({ ...o, parts: o.parts.filter((x) => x.positions.length >= 9) })).filter((o) => o.parts.length > 0)
  if (objects.length === 0) throw new Error('Nothing to export.')
  if (filaments.length === 0) throw new Error('No filaments given.')
  const MATERIALS = 1
  let nextId = 2
  const resources: string[] = [
    `  <basematerials id="${MATERIALS}">\n` +
      filaments.map((f, i) => `   <base name="${esc(f.name ?? `Filament ${i + 1}`)}" displaycolor="${f.color.toUpperCase()}"/>`).join('\n') +
      `\n  </basematerials>`,
  ]
  const items: string[] = []
  let x = 0
  for (const obj of objects) {
    const b = boundsOf(obj.parts)
    const cx = (b.minX + b.maxX) / 2
    const cy = (b.minY + b.maxY) / 2
    const components: string[] = []
    for (const part of obj.parts) {
      const id = nextId++
      const slot = Math.min(Math.max(part.filament, 1), filaments.length) - 1
      resources.push(`  <object id="${id}" name="${esc(part.name)}" type="model" pid="${MATERIALS}" pindex="${slot}">\n${meshXml(part.positions, cx, cy, b.minZ).xml}\n  </object>`)
      components.push(`    <component objectid="${id}"/>`)
    }
    const objId = nextId++
    resources.push(`  <object id="${objId}" name="${esc(obj.name)}" type="model">\n   <components>\n${components.join('\n')}\n   </components>\n  </object>`)
    const w = b.maxX - b.minX
    items.push(`  <item objectid="${objId}" transform="1 0 0 0 1 0 0 0 1 ${num(x + w / 2)} ${num((b.maxY - b.minY) / 2)} 0"/>`)
    x += w + ROW_GAP
  }
  const zip = new JSZip()
  const add = (path: string, text: string): void => {
    zip.file(path, text, { createFolders: false })
  }
  add(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n</Types>`,
  )
  add(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="${REL_MODEL}"/>\n</Relationships>`,
  )
  add(
    '3D/3dmodel.model',
    `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n` +
      ` <metadata name="Title">${esc(title)}</metadata>\n <metadata name="Application">LithoLab</metadata>\n` +
      ` <resources>\n${resources.join('\n')}\n </resources>\n <build>\n${items.join('\n')}\n </build>\n</model>\n`,
  )
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } })
}

/* ---------- lithophane layers -> filament slots ---------- */

export interface LayerFile {
  /** STL name without folder or extension, e.g. "layer-Cyan [PLA Basic]", "layer-plate". */
  name: string
  positions: Float32Array
}

/** One filament slot of the lithophane: the colours loaded into it, in swap order. */
export interface ColorSlot {
  names: string[]
  hexes: string[]
  /** The layer STL name this slot prints, after "layer-" (and an optional "<n>-" prefix). */
  file: string
  /** The real filament behind each colour, where known (same order as `hexes`). */
  refs?: (FilamentRef | null)[]
}

export const filamentKind = (name: string): FilamentKind => (/matte/i.test(name) ? 'matte' : 'basic')

/** The filament a colour slot is loaded with first. */
function slotFilament(s: ColorSlot): Filament {
  const ref = s.refs?.[0]
  const name = s.names[0] ?? ''
  if (!ref) return { color: s.hexes[0] ?? '#FFFFFF', kind: filamentKind(name), ...(name ? { name } : {}) }
  return {
    color: ref.hex,
    kind: filamentKind(ref.line || name),
    name: [ref.brand, ref.line, ref.color].filter(Boolean).join(' '),
    brand: ref.brand,
    ...(ref.line ? { line: ref.line } : {}),
    ...(ref.slicerId ? { slicerId: ref.slicerId } : {}),
  }
}

/**
 * Assigns every lithophane layer to a filament. Each colour slot gets its own filament; the base
 * plate, border and texture print in white (the slot holding #FFFFFF, else the last slot).
 */
export function mapLithoLayers(files: LayerFile[], slots: ColorSlot[]): { parts: Part[]; filaments: Filament[] } {
  const filaments: Filament[] = slots.map(slotFilament)
  let white = slots.findIndex((s) => s.hexes.some((h) => h.toUpperCase() === '#FFFFFF'))
  if (white < 0) white = slots.length - 1
  if (white < 0) {
    filaments.push({ color: '#FFFFFF', kind: 'basic', name: 'White' })
    white = 0
  }
  const parts = files.map((f) => {
    const rest = f.name.replace(/^layer-/, '')
    let slot = slots.findIndex((s) => rest === s.file || rest.replace(/^\d+-/, '') === s.file)
    if (slot < 0) slot = white
    return { name: rest, positions: f.positions, filament: slot + 1 }
  })
  return { parts, filaments }
}
