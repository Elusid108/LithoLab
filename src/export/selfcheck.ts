/**
 * Checks the Bambu project writer. Pass a path to also write the test project to disk, e.g.
 *   tsx src/export/selfcheck.ts out.3mf
 * so it can be opened (or sliced from the command line) in Bambu Studio.
 */
import { writeFileSync } from 'node:fs'
import JSZip from 'jszip'
import template from './bambuTemplate.json' with { type: 'json' }
import {
  buildBambuProject,
  flipFaceDown,
  mapLithoLayers,
  parseBinaryStl,
  plateColumns,
  placeOnPlate,
  plateOrigin,
  projectSettings,
  towerSize,
  type BambuTemplate,
  type ColorSlot,
  type Plate,
} from './threeMf.ts'
import { positionsToBinaryStl } from '../frame/geom/stl.ts'

const tpl = template as unknown as BambuTemplate
let failed = 0
function ok(cond: boolean, msg: string): void {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
  if (!cond) failed++
}

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Float32Array {
  const p = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ]
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
  const out: number[] = []
  for (const q of quads) out.push(...p[q[0]!]!, ...p[q[1]!]!, ...p[q[2]!]!, ...p[q[0]!]!, ...p[q[2]!]!, ...p[q[3]!]!)
  return new Float32Array(out)
}

// STL round trip
const cube = box(0, 0, 0, 10, 10, 2)
const back = parseBinaryStl(positionsToBinaryStl(cube))
ok(back.length === cube.length && back.every((n, i) => n === cube[i]), 'binary STL round trip')

// plate layout, as Bambu Studio arranges plates
ok(plateColumns(1) === 1 && plateColumns(2) === 2 && plateColumns(3) === 2 && plateColumns(5) === 3, 'plate columns')
const o2 = plateOrigin(1, 3, { width: 256, depth: 256 })
const o3 = plateOrigin(2, 3, { width: 256, depth: 256 })
ok(Math.abs(o2.x - 307.2) < 1e-9 && o2.y === 0, 'plate 2 sits right of plate 1')
ok(Math.abs(o3.x) < 1e-9 && Math.abs(o3.y + 307.2) < 1e-9, 'plate 3 sits below plate 1')

// a small stand-in lithophane: base plate, three colour regions, border, texture on top
const slots: ColorSlot[] = [
  { names: ['Cyan [PLA Basic]'], hexes: ['#0086D6'], file: 'Cyan [PLA Basic]' },
  { names: ['Magenta [PLA Basic]'], hexes: ['#EC008C'], file: 'Magenta [PLA Basic]' },
  { names: ['Matte Latte Brown [PLA Matte]'], hexes: ['#D3B7A7'], file: 'Matte Latte Brown [PLA Matte]' },
  { names: ['White [PLA Basic]'], hexes: ['#FFFFFF'], file: 'White [PLA Basic]' },
]
const m = mapLithoLayers(
  [
    { name: 'layer-plate', positions: box(0, 0, 0, 60, 80, 0.15) },
    { name: 'layer-border', positions: box(-3, -3, 0, 0, 83, 3) },
    { name: 'layer-Cyan [PLA Basic]', positions: box(0, 0, 0.15, 20, 80, 0.65) },
    { name: 'layer-Magenta [PLA Basic]', positions: box(20, 0, 0.15, 40, 80, 0.65) },
    { name: 'layer-Matte Latte Brown [PLA Matte]', positions: box(40, 0, 0.15, 50, 80, 0.65) },
    { name: 'layer-White [PLA Basic]', positions: box(50, 0, 0.15, 60, 80, 0.65) },
    { name: 'layer-texture-White [PLA Basic]', positions: box(0, 0, 0.65, 60, 80, 2) },
  ],
  slots,
)
ok(m.filaments.map((f) => f.color).join() === '#0086D6,#EC008C,#D3B7A7,#FFFFFF', 'one filament per colour slot')
ok(m.filaments.map((f) => f.kind).join() === 'basic,basic,matte,basic', 'filament type follows the palette name')
ok(m.parts.map((p) => p.filament).join() === '4,4,1,2,3,4,4', 'plate, border and texture print in white')

const filaments = [...m.filaments, { color: '#2B2629', kind: 'basic' as const }]
const frameSlot = filaments.length
// a stepped "frame": wide at the bottom, narrow on top, so flipping it is visible in the result
const stepped = new Float32Array([...box(-50, -60, 3, 60, 90, 10), ...box(-20, -30, 10, 30, 40, 20)])
const flipped = flipFaceDown(stepped)
const structural = { layer_height: '0.1', wall_loops: '4', top_shell_layers: '7', bottom_shell_layers: '5', bottom_surface_pattern: 'monotonic', sparse_infill_density: '15%', sparse_infill_pattern: 'grid', skin_infill_density: '15%', skeleton_infill_density: '15%' }
const plates: Plate[] = [
  { name: 'Lithophane', objects: [{ name: 'Lithophane', parts: m.parts }] },
  { name: 'Backer', objects: [{ name: 'Backer', parts: [{ name: 'Backer', positions: box(5, 5, 7, 105, 155, 9), filament: frameSlot }], settings: structural }] },
  { name: 'Frame', objects: [{ name: 'Frame', parts: [{ name: 'Frame', positions: flipped, filament: frameSlot }], settings: structural }] },
]
const { blob, oversize, bed } = await buildBambuProject(plates, {
  title: 'check',
  template: tpl,
  filaments,
  // the same set the app writes (enable_prime_tower is already the preset value, so it is not declared)
  processOverrides: {
    layer_height: '0.05',
    initial_layer_print_height: '0.15',
    wall_loops: '2',
    top_shell_layers: '999',
    bottom_shell_layers: '999',
    bottom_surface_pattern: 'monotonicline',
    sparse_infill_density: '100%',
    sparse_infill_pattern: 'zig-zag',
    skin_infill_density: '100%',
    skeleton_infill_density: '100%',
    prime_tower_rib_wall: '0',
    enable_prime_tower: '1',
  },
  bedType: 'High Temp Plate',
})
ok(bed.width === 256 && bed.depth === 256, 'bed size read from the printer preset')
ok(oversize.length === 0, 'nothing oversize')
const bytes = await blob.arrayBuffer()
const zip = await JSZip.loadAsync(bytes)
for (const f of [
  '[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model', '3D/_rels/3dmodel.model.rels',
  '3D/Objects/object_1.model', '3D/Objects/object_2.model', '3D/Objects/object_3.model',
  'Metadata/model_settings.config', 'Metadata/project_settings.config',
])
  ok(!!zip.file(f), `has ${f}`)
ok(Object.values(zip.files).every((f) => !f.dir), 'no folder entries in the archive')
const model = await zip.file('3D/3dmodel.model')!.async('string')
const cfg = await zip.file('Metadata/model_settings.config')!.async('string')
const obj1 = await zip.file('3D/Objects/object_1.model')!.async('string')
const ps = JSON.parse(await zip.file('Metadata/project_settings.config')!.async('string')) as Record<string, unknown>
ok(/<metadata name="Application">BambuStudio-\d/.test(model), 'marked as a Bambu Studio project')
ok((model.match(/<item /g) ?? []).length === 3, 'three build items')
ok((obj1.match(/<object /g) ?? []).length === 7 && (obj1.match(/<triangle /g) ?? []).length === 84, 'lithophane keeps its 7 parts')
ok((obj1.match(/<vertex /g) ?? []).length === 56, 'vertices are welded')
ok((cfg.match(/<plate>/g) ?? []).length === 3, 'three plates')
ok((cfg.match(/key="layer_height" value="0.1"/g) ?? []).length === 2 && !/key="layer_height" value="0.05"/.test(cfg), 'backer and frame carry their own layer height; the lithophane uses the project settings')
const obj3 = await zip.file('3D/Objects/object_3.model')!.async('string')
const top = [...obj3.matchAll(/<vertex x="([-\d.]+)" y="[-\d.]+" z="17"/g)].map((x) => Number(x[1]))
const bottom = [...obj3.matchAll(/<vertex x="([-\d.]+)" y="[-\d.]+" z="0"/g)].map((x) => Number(x[1]))
ok(Math.max(...bottom) - Math.min(...bottom) === 50 && Math.max(...top) - Math.min(...top) === 110, 'the frame is turned over: its narrow top is now on the bed')
ok((obj3.match(/<triangle /g) ?? []).length === 24, 'flipping keeps every triangle')
const items = [...model.matchAll(/transform="1 0 0 0 1 0 0 0 1 ([-\d.]+) ([-\d.]+) ([-\d.]+)" printable/g)].map((x) => [Number(x[1]), Number(x[2]), Number(x[3])])
const want = [[128, 128, 0], [435.2, 128, 0], [128, -179.2, 0]]
ok(JSON.stringify(ps.wipe_tower_x) === '["173.5","15","15"]' && JSON.stringify(ps.wipe_tower_y) === '["76.57143","220","220"]', 'prime tower sits right of the lithophane; other plates keep the default')
ok(items.length === 3 && items.every((it, i) => it.every((v, k) => Math.abs(v - want[i]![k]!) < 0.001)), 'each object sits at the centre of its plate')
const zs = [...obj1.matchAll(/ z="([-\d.]+)"/g)].map((x) => Number(x[1]))
ok(Math.min(...zs) === 0, 'objects rest on the bed')
const ids = new Set([...model.matchAll(/<object id="(\d+)"/g)].map((x) => x[1]))
ok([...cfg.matchAll(/<object id="(\d+)"/g)].every((x) => ids.has(x[1]!)), 'config objects exist in the model')
ok([...cfg.matchAll(/key="object_id" value="(\d+)"/g)].every((x) => ids.has(x[1]!)), 'plate instances exist in the model')

// project settings
const n = filaments.length
const arr = (k: string): unknown[] => ps[k] as unknown[]
ok(arr('filament_colour').join() === '#0086D6,#EC008C,#D3B7A7,#FFFFFF,#2B2629', 'filament colours')
ok(arr('filament_settings_id').join('|') === 'Bambu PLA Basic @BBL X1C 0.2 nozzle|Bambu PLA Basic @BBL X1C 0.2 nozzle|Bambu PLA Matte @BBL X1C 0.2 nozzle|Bambu PLA Basic @BBL X1C 0.2 nozzle|Bambu PLA Basic @BBL X1C 0.2 nozzle', 'filament presets')
ok(tpl.filamentKeys.every((k) => arr(k).length === ((tpl.settings[k] as unknown[]).length / 2) * n), 'every per-filament setting has the right length')
ok(arr('filament_self_index').join() === '1,1,2,2,3,3,4,4,5,5', 'filament indices')
ok(arr('flush_volumes_matrix').length === n * n && arr('flush_volumes_vector').length === n * 2, 'flush volume sizes')
ok(arr('different_settings_to_system').length === n + 2 && arr('different_settings_to_system')[0] === 'layer_height;initial_layer_print_height;wall_loops;top_shell_layers;bottom_shell_layers;bottom_surface_pattern;sparse_infill_density;sparse_infill_pattern;skin_infill_density;skeleton_infill_density;prime_tower_rib_wall', 'changed process settings are declared; unchanged ones are not')
ok(ps.initial_layer_print_height === '0.15' && ps.layer_height === '0.05' && ps.wall_loops === '2', 'project process settings applied')
ok(ps.printer_settings_id === 'Bambu Lab X1 Carbon 0.2 nozzle' && ps.print_settings_id === '0.06mm High Quality @BBL X1C 0.2 nozzle', '0.2 mm nozzle printer and process')
ok(ps.curr_bed_type === 'High Temp Plate', 'bed type set')
const untouched = projectSettings(tpl, [{ color: '#00AE42', kind: 'basic' }, { color: '#00AE42', kind: 'matte' }])
ok(tpl.filamentKeys.every((k) => JSON.stringify(untouched[k]) === JSON.stringify(tpl.settings[k]) || k === 'filament_self_index'), 'Basic + Matte reproduces the template')

const big = await buildBambuProject(
  [{ name: 'p', objects: [{ name: 'Huge', parts: [{ name: 'h', positions: box(0, 0, 0, 300, 10, 1), filament: 1 }] }] }],
  { title: 't', template: tpl, filaments: [{ color: '#FFFFFF', kind: 'basic' }] },
)
ok(big.oversize[0] === 'Huge', 'oversize object is reported')

// prime tower room
const bed256 = { width: 256, depth: 256 }
const bb = (w: number, d: number) => ({ minX: 0, maxX: w, minY: 0, maxY: d, minZ: 0 })
const near = (a: number | undefined, b: number): boolean => a !== undefined && Math.abs(a - b) < 0.01
const ribbed = towerSize({ prime_tower_rib_wall: '1' }, 4, 256)
const plain = towerSize({ prime_tower_rib_wall: '0', prime_tower_width: '35', layer_height: '0.05', filament_prime_volume: ['30', '45'] }, 8, 256)
ok(ribbed.w === 70 && ribbed.d === 70, 'a rib-wall tower is taken as 70 mm square')
ok(plain.w === 35 && near(plain.d, 205.714), 'a plain tower at 0.05 mm layers and 8 filaments is a 35 x 206 mm strip')
ok(towerSize({ prime_tower_rib_wall: '0', layer_height: '0.05' }, 16, 256).d === 240, 'the tower estimate never exceeds the bed')
ok(placeOnPlate(bb(200, 200), bed256).tower === undefined, 'single-colour objects are centred with no tower move')
const oval = placeOnPlate(bb(100, 135), bed256, plain)
ok(oval.cx === 128 && oval.tower?.x === 192 && near(oval.tower.y, 25.143), 'a 100 mm wide lithophane stays centred with the tower strip to its right')
ok(oval.tower!.x - 4 >= 128 + 50 + 10 && oval.tower!.x + plain.w + 4 <= 252 && oval.tower!.y + plain.d + 4 <= 252, 'the strip clears the object and stays on the plate')
const tall = placeOnPlate(bb(152, 213), bed256, plain)
ok(tall.cx === 80 && tall.cy === 136.5 && tall.tower?.x === 170 && tall.tower.x + plain.w + 4 <= 252, 'a 152 x 213 mm lithophane slides left, behind the cutter corner')
const wide = placeOnPlate(bb(213, 152), bed256, plain)
ok(wide.cx === 128 && wide.cy === 128 && wide.tower === undefined, 'no room either way: left centred for the user to arrange')
const flat = placeOnPlate(bb(200, 70), bed256, ribbed)
ok(flat.cy === 128 && flat.tower?.y === 177 && flat.tower.x === 93, 'a wide, short lithophane gets a square tower behind it')

const outPath = process.argv[2]
if (outPath) {
  writeFileSync(outPath, new Uint8Array(bytes))
  console.log(`wrote ${outPath}`)
}
if (failed) {
  console.log(`${failed} check(s) failed`)
  process.exit(1)
}
console.log('3MF self-check passed')
