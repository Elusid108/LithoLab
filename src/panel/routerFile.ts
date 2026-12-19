import { growLoop, type Assembly } from '../frame/geom/assembly.ts'
import { ensureCcw, loopBounds } from '../frame/geom/plan.ts'
import { presetOuterLoop } from '../frame/geom/rectFrame.ts'
import type { PlanVertex } from '../frame/geom/types.ts'

export interface RouterSettings {
  /** Cutter diameter (mm), used for corner relief. */
  bit: number
  /** Add dog-bone relief so square-cornered parts seat in routed pockets. */
  relief: boolean
}

export const DEFAULT_ROUTER: RouterSettings = { bit: 3.175, relief: true }

export interface RouterOp {
  /** DXF layer name: order, operation and depth, e.g. 2_POCKET_STACK_16.05MM. */
  layer: string
  label: string
  /** AutoCAD colour index and matching SVG stroke. */
  aci: number
  stroke: string
  /** Depth from the back face (mm). */
  depth: number
  through: boolean
  loops: PlanVertex[][]
  /** Relief circles: x, y per circle. */
  relief: PlanVertex[]
}

export interface RouterJob {
  ops: RouterOp[]
  stock: { width: number; height: number; thickness: number }
  bit: number
  title: string
}

function f(n: number): string {
  return (Math.round(n * 1000) / 1000).toString()
}

function depthTag(d: number): string {
  // DXF R12 layer names cannot hold a dot.
  return `${(Math.round(d * 100) / 100).toString().replace('.', 'p')}MM`
}

/** Corners of a pocket a round cutter cannot reach: one relief circle each. */
function reliefPoints(loop: PlanVertex[], radius: number): PlanVertex[] {
  const out: PlanVertex[] = []
  const n = loop.length
  for (let i = 0; i < n; i++) {
    const a = loop[(i - 1 + n) % n]!
    const p = loop[i]!
    const c = loop[(i + 1) % n]!
    const l1 = Math.hypot(p.x - a.x, p.y - a.y)
    const l2 = Math.hypot(c.x - p.x, c.y - p.y)
    if (l1 < radius || l2 < radius) continue
    const d1 = { x: (p.x - a.x) / l1, y: (p.y - a.y) / l1 }
    const d2 = { x: (c.x - p.x) / l2, y: (c.y - p.y) / l2 }
    const turn = Math.atan2(d1.x * d2.y - d1.y * d2.x, d1.x * d2.x + d1.y * d2.y)
    if (turn < (25 * Math.PI) / 180) continue
    const bx = d2.x - d1.x
    const by = d2.y - d1.y
    const bl = Math.hypot(bx, by)
    if (bl < 1e-9) continue
    out.push({ x: p.x + (bx / bl) * radius, y: p.y + (by / bl) * radius })
  }
  return out
}

/**
 * 2.5D routing job for the frame, drawn looking at the BACK face (mirrored
 * left to right), because the rabbet pockets are cut from the back.
 */
export function buildRouterJob(a: Assembly, settings: RouterSettings, title: string): RouterJob {
  const flip = (loop: PlanVertex[]): PlanVertex[] => ensureCcw(loop.map((p) => ({ x: -p.x, y: p.y })))
  const p = a.params
  const outer = flip(p.shape === 'imported' ? growLoop(a.sight, p.mouldingWidth) : presetOuterLoop(p))
  const bit = Math.max(0.5, settings.bit)
  const rel = (loop: PlanVertex[]): PlanVertex[] => (settings.relief ? reliefPoints(loop, bit / 2) : [])
  const ops: RouterOp[] = []
  let n = 1
  if (a.channelRing && p.channel) {
    const loop = flip(a.channelRing)
    ops.push({
      layer: `${n++}_POCKET_CHANNEL_${depthTag(p.channel.depth)}`,
      label: 'Pocket: LED channel and backer seat',
      aci: 3,
      stroke: '#00a000',
      depth: p.channel.depth,
      through: false,
      loops: [loop],
      relief: rel(loop),
    })
  }
  const pocket = flip(a.pocket)
  ops.push({
    layer: `${n++}_POCKET_STACK_${depthTag(p.rabbetDepth)}`,
    label: 'Pocket: lithophane and glass',
    aci: 5,
    stroke: '#0000ff',
    depth: p.rabbetDepth,
    through: false,
    loops: [pocket],
    relief: rel(pocket),
  })
  ops.push({
    layer: `${n++}_CUT_OPENING_THROUGH`,
    label: 'Cut through, inside the line: picture opening',
    aci: 6,
    stroke: '#c000c0',
    depth: p.mouldingHeight,
    through: true,
    loops: [flip(a.sight)],
    relief: [],
  })
  ops.push({
    layer: `${n++}_CUT_OUTSIDE_THROUGH`,
    label: 'Cut through, outside the line: frame outline',
    aci: 1,
    stroke: '#ff0000',
    depth: p.mouldingHeight,
    through: true,
    loops: [outer],
    relief: [],
  })
  const b = loopBounds(outer)
  return {
    ops,
    stock: { width: b.maxX - b.minX, height: b.maxY - b.minY, thickness: p.mouldingHeight },
    bit,
    title,
  }
}

/** ASCII DXF (R12), millimetres, one layer per operation. Origin at the frame centre. */
export function routerToDxf(job: RouterJob): string {
  const o: string[] = []
  const add = (...pairs: (string | number)[]) => {
    for (const p of pairs) o.push(String(p))
  }
  add(0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1009', 9, '$INSUNITS', 70, 4, 9, '$MEASUREMENT', 70, 1, 0, 'ENDSEC')
  add(0, 'SECTION', 2, 'TABLES', 0, 'TABLE', 2, 'LAYER', 70, job.ops.length)
  for (const op of job.ops) add(0, 'LAYER', 2, op.layer, 70, 0, 62, op.aci, 6, 'CONTINUOUS')
  add(0, 'ENDTAB', 0, 'ENDSEC')
  add(0, 'SECTION', 2, 'ENTITIES')
  for (const op of job.ops) {
    for (const loop of op.loops) {
      add(0, 'POLYLINE', 8, op.layer, 62, op.aci, 66, 1, 70, 1)
      for (const p of loop) add(0, 'VERTEX', 8, op.layer, 10, f(p.x), 20, f(p.y), 30, 0)
      add(0, 'SEQEND', 8, op.layer)
    }
    for (const c of op.relief) add(0, 'CIRCLE', 8, op.layer, 62, op.aci, 10, f(c.x), 20, f(c.y), 30, 0, 40, f(job.bit / 2))
  }
  add(0, 'ENDSEC', 0, 'EOF')
  return o.join('\n') + '\n'
}

export function routerToSvg(job: RouterJob, opts: { preview?: boolean } = {}): string {
  const pad = opts.preview ? 4 : 1
  const hw = job.stock.width / 2 + pad
  const hh = job.stock.height / 2 + pad
  const outer = job.ops[job.ops.length - 1]!.loops[0]!
  const b = loopBounds(outer)
  const X = (x: number) => f(x - b.minX + pad)
  const Y = (y: number) => f(b.maxY - y + pad)
  const w = 2 * hw
  const h = 2 * hh
  const sw = opts.preview ? Math.max(0.2, Math.max(w, h) / 600) : 0.1
  const size = opts.preview ? '' : ` width="${f(w)}mm" height="${f(h)}mm"`
  const o: string[] = [`<svg xmlns="http://www.w3.org/2000/svg"${size} viewBox="0 0 ${f(w)} ${f(h)}">`]
  o.push(`<title>${job.title.replace(/[<&>]/g, '')}</title>`)
  for (const op of job.ops) {
    o.push(`<g id="${op.layer}" fill="none" stroke="${op.stroke}" stroke-width="${f(sw)}">`)
    for (const loop of op.loops) o.push(`<path d="M${loop.map((p) => `${X(p.x)} ${Y(p.y)}`).join('L')}Z"/>`)
    for (const c of op.relief) o.push(`<circle cx="${X(c.x)}" cy="${Y(c.y)}" r="${f(job.bit / 2)}"/>`)
    o.push('</g>')
  }
  o.push('</svg>')
  return o.join('\n')
}

export function routerSetupSheet(job: RouterJob, flatFace: boolean): string {
  const s = job.stock
  const L: string[] = []
  L.push(`${job.title} - routing / milling setup`, '')
  L.push(`Stock: at least ${f(Math.ceil(s.width))} x ${f(Math.ceil(s.height))} mm, ${f(s.thickness)} mm thick.`)
  L.push('Units: millimetres. Origin (0, 0) is the centre of the frame.')
  L.push('')
  L.push('The drawing shows the BACK of the frame (mirrored left to right).')
  L.push('Clamp the stock front face down and set Z zero on the back face (top of the stock).')
  L.push('', 'Operations, in order. Each one is its own DXF layer / SVG group:')
  for (const op of job.ops) {
    L.push(`  ${op.layer}`)
    L.push(`      ${op.label}. ${op.through ? `Through cut (${f(op.depth)} mm), use tabs or a spoilboard.` : `Depth ${f(op.depth)} mm from the back face.`}`)
    if (op.relief.length) L.push(`      ${op.relief.length} corner relief circle(s), ${f(job.bit)} mm diameter, cut to the same depth.`)
  }
  L.push('')
  L.push(`Corner relief assumes a ${f(job.bit)} mm cutter. Inside corners end up with the cutter radius;`)
  L.push('the relief circles let square-cornered parts seat. Use a cutter of this size or smaller.')
  L.push('Pocket sizes already include the fit clearances shown in assembly.txt.')
  if (!flatFace) {
    L.push('')
    L.push('The chosen moulding profile has a shaped front face. This file cuts the flat-stock version:')
    L.push('shape the front with a profile bit, or machine stl/frame.stl with 3D toolpaths.')
  }
  return L.join('\n') + '\n'
}
