/**
 * Writes a multi-plate .3mf that Bambu Studio opens with each object on its own plate.
 *
 * Layout follows what Bambu Studio itself writes (3MF core + production-style components,
 * `Metadata/model_settings.config` for plates, per-part extruders and per-object layer height).
 * The Application tag is deliberately not "BambuStudio-…", so Bambu Studio treats the file as a
 * third-party project: it keeps the user's own printer/filament presets and only reads the model,
 * plate membership and the per-object settings written here.
 */
import JSZip from 'jszip'

export interface Part {
  name: string
  /** Triangle soup: 9 floats per triangle, millimetres. */
  positions: Float32Array
  /** 1-based filament slot. */
  extruder: number
}

export interface PrintObject {
  name: string
  parts: Part[]
  /** Per-object layer height in mm (optional). */
  layerHeight?: number
}

export interface Plate {
  name: string
  objects: PrintObject[]
}

export interface BedSize {
  width: number
  depth: number
}

/** Bambu Studio lays plates out in a grid with a gap of 1/5 of the bed size. */
export const PLATE_GAP = 1 / 5

export function plateColumns(count: number): number {
  const v = Math.sqrt(count)
  const r = Math.round(v)
  return Math.max(1, v > r ? r + 1 : r)
}

export function plateOrigin(index: number, count: number, bed: BedSize): { x: number; y: number } {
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

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const num = (n: number): string => {
  const s = n.toFixed(6)
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

interface Welded {
  vertices: string
  triangles: string
  triCount: number
  vertCount: number
}

function weld(pos: Float32Array): Welded {
  const index = new Map<string, number>()
  const v: string[] = []
  const t: string[] = []
  let degenerate = 0
  const idOf = (x: number, y: number, z: number): number => {
    const key = `${x},${y},${z}`
    let i = index.get(key)
    if (i === undefined) {
      i = index.size
      index.set(key, i)
      v.push(`     <vertex x="${num(x)}" y="${num(y)}" z="${num(z)}"/>`)
    }
    return i
  }
  for (let o = 0; o + 8 < pos.length; o += 9) {
    const a = idOf(pos[o]!, pos[o + 1]!, pos[o + 2]!)
    const b = idOf(pos[o + 3]!, pos[o + 4]!, pos[o + 5]!)
    const c = idOf(pos[o + 6]!, pos[o + 7]!, pos[o + 8]!)
    if (a === b || b === c || a === c) {
      degenerate++
      continue
    }
    t.push(`     <triangle v1="${a}" v2="${b}" v3="${c}"/>`)
  }
  void degenerate
  return { vertices: v.join('\n'), triangles: t.join('\n'), triCount: t.length, vertCount: index.size }
}

function objectBounds(obj: PrintObject): { minX: number; maxX: number; minY: number; maxY: number; minZ: number } {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  for (const p of obj.parts) {
    const a = p.positions
    for (let i = 0; i + 2 < a.length; i += 3) {
      const x = a[i]!
      const y = a[i + 1]!
      const z = a[i + 2]!
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (z < minZ) minZ = z
    }
  }
  return { minX, maxX, minY, maxY, minZ }
}

export interface Build3mfOptions {
  bed: BedSize
  title: string
  appVersion: string
}

export interface Build3mfResult {
  blob: Blob
  /** Objects wider than the bed, by name. */
  oversize: string[]
}

export async function build3mf(plates: Plate[], opts: Build3mfOptions): Promise<Build3mfResult> {
  const live = plates.filter((p) => p.objects.some((o) => o.parts.some((x) => x.positions.length > 0)))
  if (live.length === 0) throw new Error('Nothing to export.')
  let nextId = 1
  const resources: string[] = []
  const buildItems: string[] = []
  const objectConfigs: string[] = []
  const plateConfigs: string[] = []
  const oversize: string[] = []

  live.forEach((plate, plateIdx) => {
    const origin = plateOrigin(plateIdx, live.length, opts.bed)
    const instances: string[] = []
    for (const obj of plate.objects) {
      const parts = obj.parts.filter((p) => p.positions.length > 0)
      if (parts.length === 0) continue
      const b = objectBounds({ ...obj, parts })
      if (b.maxX - b.minX > opts.bed.width || b.maxY - b.minY > opts.bed.depth) oversize.push(obj.name)
      const tx = origin.x + opts.bed.width / 2 - (b.minX + b.maxX) / 2
      const ty = origin.y + opts.bed.depth / 2 - (b.minY + b.maxY) / 2
      const tz = -b.minZ

      const partIds: number[] = []
      const partConfigs: string[] = []
      for (const part of parts) {
        const w = weld(part.positions)
        const id = nextId++
        partIds.push(id)
        resources.push(
          `  <object id="${id}" type="model">\n   <mesh>\n    <vertices>\n${w.vertices}\n    </vertices>\n    <triangles>\n${w.triangles}\n    </triangles>\n   </mesh>\n  </object>`,
        )
        partConfigs.push(
          `    <part id="${id}" subtype="normal_part">\n` +
            `     <metadata key="name" value="${esc(part.name)}"/>\n` +
            `     <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n` +
            `     <metadata key="extruder" value="${part.extruder}"/>\n` +
            `     <mesh_stat face_count="${w.triCount}" edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>\n` +
            `    </part>`,
        )
      }
      const objId = nextId++
      resources.push(
        `  <object id="${objId}" type="model">\n   <components>\n${partIds
          .map((id) => `    <component objectid="${id}"/>`)
          .join('\n')}\n   </components>\n  </object>`,
      )
      buildItems.push(
        `  <item objectid="${objId}" transform="1 0 0 0 1 0 0 0 1 ${num(tx)} ${num(ty)} ${num(tz)}" printable="1"/>`,
      )
      objectConfigs.push(
        `  <object id="${objId}">\n` +
          `   <metadata key="name" value="${esc(obj.name)}"/>\n` +
          `   <metadata key="extruder" value="1"/>\n` +
          (obj.layerHeight ? `   <metadata key="layer_height" value="${num(obj.layerHeight)}"/>\n` : '') +
          partConfigs.join('\n') +
          `\n  </object>`,
      )
      instances.push(
        `   <model_instance>\n    <metadata key="object_id" value="${objId}"/>\n    <metadata key="instance_id" value="0"/>\n    <metadata key="identify_id" value="${100 + objId}"/>\n   </model_instance>`,
      )
    }
    plateConfigs.push(
      `  <plate>\n   <metadata key="plater_id" value="${plateIdx + 1}"/>\n   <metadata key="plater_name" value="${esc(plate.name)}"/>\n   <metadata key="locked" value="false"/>\n${instances.join('\n')}\n  </plate>`,
    )
  })

  const date = new Date().toISOString().slice(0, 10)
  const model =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n` +
    ` <metadata name="Application">LithoLab-${esc(opts.appVersion)}</metadata>\n` +
    ` <metadata name="BambuStudio:3mfVersion">1</metadata>\n` +
    ` <metadata name="Title">${esc(opts.title)}</metadata>\n` +
    ` <metadata name="CreationDate">${date}</metadata>\n` +
    ` <metadata name="ModificationDate">${date}</metadata>\n` +
    ` <resources>\n${resources.join('\n')}\n </resources>\n` +
    ` <build>\n${buildItems.join('\n')}\n </build>\n` +
    `</model>\n`

  const settings = `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${objectConfigs.join('\n')}\n${plateConfigs.join('\n')}\n</config>\n`

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n` +
    ` <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n` +
    ` <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n` +
    ` <Default Extension="config" ContentType="text/xml"/>\n` +
    ` <Default Extension="txt" ContentType="text/plain"/>\n` +
    `</Types>`
  const rels =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    ` <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n` +
    `</Relationships>`

  const zip = new JSZip()
  const f = { createFolders: false }
  zip.file('[Content_Types].xml', contentTypes, f)
  zip.file('_rels/.rels', rels, f)
  zip.file('3D/3dmodel.model', model, f)
  zip.file('Metadata/model_settings.config', settings, f)
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } })
  return { blob, oversize }
}

/* ---------- lithophane layer -> filament slot mapping ---------- */

export interface LayerFile {
  /** e.g. "layer-Cyan", "layer-2-Cyan", "layer-plate", "layer-border", "layer-texture-White" */
  name: string
  positions: Float32Array
}

export interface FilamentLegend {
  slot: number
  color: string
}

/**
 * Gives every distinct colour its own filament slot (in order of first appearance). The base
 * plate, border and texture print in the white filament (the colour the texture layer names, else
 * a colour called "white", else slot 1).
 */
export function mapLithoLayers(files: LayerFile[]): { parts: Part[]; legend: FilamentLegend[] } {
  const colourOf = (n: string): string | null => {
    if (n === 'layer-plate' || n === 'layer-border') return null
    return n.replace(/^layer-texture-/, '').replace(/^layer-(\d+-)?/, '')
  }
  const colours: string[] = []
  const add = (c: string): number => {
    let i = colours.indexOf(c)
    if (i < 0) {
      colours.push(c)
      i = colours.length - 1
    }
    return i + 1
  }
  const texture = files.find((f) => f.name.startsWith('layer-texture-'))
  for (const f of files) {
    const c = colourOf(f.name)
    if (c) add(c)
  }
  const white = texture
    ? colourOf(texture.name)!
    : colours.find((c) => /white/i.test(c)) ?? colours[0] ?? 'Base'
  const baseSlot = add(white)
  const parts = files.map((f) => {
    const c = colourOf(f.name)
    return { name: f.name.replace(/^layer-/, ''), positions: f.positions, extruder: c ? add(c) : baseSlot }
  })
  return { parts, legend: colours.map((color, i) => ({ slot: i + 1, color })) }
}
