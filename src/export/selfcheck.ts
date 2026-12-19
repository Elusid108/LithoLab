import JSZip from 'jszip'
import { build3mf, mapLithoLayers, parseBinaryStl, plateColumns, plateOrigin, type Plate } from './threeMf.ts'
import { positionsToBinaryStl } from '../frame/geom/stl.ts'

let failed = 0
function ok(cond: boolean, msg: string): void {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
  if (!cond) failed++
}

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Float32Array {
  const v = (x: number, y: number, z: number) => [x, y, z]
  const p = [v(x0, y0, z0), v(x1, y0, z0), v(x1, y1, z0), v(x0, y1, z0), v(x0, y0, z1), v(x1, y0, z1), v(x1, y1, z1), v(x0, y1, z1)]
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
  const out: number[] = []
  for (const [a, b, c, d] of quads as number[][]) {
    out.push(...p[a!]!, ...p[b!]!, ...p[c!]!, ...p[a!]!, ...p[c!]!, ...p[d!]!)
  }
  return new Float32Array(out)
}

// STL round trip
const cube = box(0, 0, 0, 10, 10, 2)
const back = parseBinaryStl(positionsToBinaryStl(cube))
ok(back.length === cube.length && back.every((n, i) => n === cube[i]), 'binary STL round trip')

// plate layout (Bambu: columns = round-up of sqrt, stride = size * 1.2)
ok(plateColumns(3) === 2 && plateColumns(4) === 2 && plateColumns(5) === 3, 'plate column counts 3->2, 4->2, 5->3')
const o3 = plateOrigin(2, 3, { width: 256, depth: 256 })
ok(Math.abs(o3.x) < 1e-9 && Math.abs(o3.y + 307.2) < 1e-9, 'third of three plates sits one row down')

// layer mapping
const m = mapLithoLayers([
  { name: 'layer-plate', positions: cube },
  { name: 'layer-border', positions: cube },
  { name: 'layer-Cyan', positions: cube },
  { name: 'layer-Magenta', positions: cube },
  { name: 'layer-texture-White', positions: cube },
])
ok(m.legend.map((l) => l.color).join(',') === 'Cyan,Magenta,White', 'filament legend order')
ok(m.parts[0]!.extruder === 3 && m.parts[1]!.extruder === 3 && m.parts[4]!.extruder === 3, 'plate/border/texture use the white slot')
ok(m.parts[2]!.extruder === 1 && m.parts[3]!.extruder === 2, 'colour layers use their own slots')

// full file
const plates: Plate[] = [
  { name: 'Lithophane', objects: [{ name: 'Lithophane', layerHeight: 0.05, parts: m.parts }] },
  { name: 'Backer', objects: [{ name: 'Backer', parts: [{ name: 'backer', positions: box(5, 5, 7, 105, 155, 9), extruder: 1 }] }] },
  { name: 'Frame', objects: [{ name: 'Frame', parts: [{ name: 'frame', positions: box(-50, -60, 3, 60, 90, 20), extruder: 1 }] }] },
]
const { blob, oversize } = await build3mf(plates, { bed: { width: 256, depth: 256 }, title: 'check', appVersion: '0' })
ok(oversize.length === 0, 'nothing oversize')
const zip = await JSZip.loadAsync(await blob.arrayBuffer())
for (const f of ['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model', 'Metadata/model_settings.config'])
  ok(!!zip.file(f), `has ${f}`)
const model = await zip.file('3D/3dmodel.model')!.async('string')
const cfg = await zip.file('Metadata/model_settings.config')!.async('string')
ok((model.match(/<object /g) ?? []).length === 5 + 1 + 2 + 2, 'object count (5 layer parts + assembly, backer part + obj, frame part + obj)')
ok((model.match(/<item /g) ?? []).length === 3, 'three build items')
ok((model.match(/<triangle /g) ?? []).length === 12 * 7, 'every cube keeps 12 triangles')
ok((model.match(/<vertex /g) ?? []).length === 8 * 7, 'vertices are welded (8 per cube)')
ok((cfg.match(/<plate>/g) ?? []).length === 3, 'three plates')
ok(/key="layer_height" value="0.05"/.test(cfg), 'layer height on the lithophane object')
ok(/key="extruder" value="3"/.test(cfg), 'extruder slots written')
// item translations land inside each plate
const items = [...model.matchAll(/transform="1 0 0 0 1 0 0 0 1 ([-\d.]+) ([-\d.]+) ([-\d.]+)"/g)].map((x) => [Number(x[1]), Number(x[2]), Number(x[3])])
ok(items.length === 3, 'item transforms parse')
const expect = [[128 - 5, 128 - 5, 0], [307.2 + 128 - 55, 128 - 80, -7], [128 - 5, -307.2 + 128 - 15, -3]]
ok(items.every((it, i) => it.every((v, k) => Math.abs(v - expect[i]![k]!) < 0.01)), 'items are centred on their own plate')
// every part id referenced by a component exists as an object
const ids = new Set([...model.matchAll(/<object id="(\d+)"/g)].map((x) => x[1]))
ok([...model.matchAll(/<component objectid="(\d+)"/g)].every((x) => ids.has(x[1]!)), 'components reference real objects')
ok([...cfg.matchAll(/<part id="(\d+)"/g)].every((x) => ids.has(x[1]!)), 'config parts reference real objects')

const big = await build3mf([{ name: 'p', objects: [{ name: 'Huge', parts: [{ name: 'h', positions: box(0, 0, 0, 300, 10, 1), extruder: 1 }] }] }], { bed: { width: 256, depth: 256 }, title: 't', appVersion: '0' })
ok(big.oversize[0] === 'Huge', 'oversize object is reported')

if (failed) {
  console.log(`${failed} check(s) failed`)
  process.exit(1)
}
console.log('3MF self-check passed')
