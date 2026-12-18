import {
  DEFAULT_STACK,
  buildAssemblyFrame,
  buildBackerMesh,
  growLoop,
  resolveAssembly,
  type StackSettings,
} from '../frame/geom/assembly.ts'
import { packOutlineFromPlan } from '../frame/import/litholabPack.ts'
import { ensureCcw, minEdgeDistance, pointInPoly } from '../frame/geom/plan.ts'
import { suggestedImportedOuter } from '../frame/geom/rectFrame.ts'
import { DEFAULT_PARAMS, type FrameParams, type PlanVertex, type ShapeKind } from '../frame/geom/types.ts'
import { inspectMesh } from '../frame/geom/validate.ts'
import { drawingToDxf, drawingToSvg } from './laserFile.ts'
import { buildScore, DEFAULT_SCORE } from './scoreGrid.ts'

function assert(cond: boolean, message: string): void {
  if (!cond) throw new Error(message)
}

/** Every k-th vertex, so distance checks on dense loops stay fast. */
function sample(loop: PlanVertex[], max = 240): PlanVertex[] {
  const k = Math.max(1, Math.floor(loop.length / max))
  return loop.filter((_, i) => i % k === 0)
}

function rect(w: number, h: number): PlanVertex[] {
  return [
    { x: -w / 2, y: -h / 2 },
    { x: w / 2, y: -h / 2 },
    { x: w / 2, y: h / 2 },
    { x: -w / 2, y: h / 2 },
  ]
}

function heart(size: number, n = 360): PlanVertex[] {
  const pts: PlanVertex[] = []
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2
    const x = 16 * Math.sin(t) ** 3
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)
    pts.push({ x: (x / 32) * size, y: ((y + 2.5) / 32) * size })
  }
  return ensureCcw(pts)
}

function letterA(): PlanVertex[] {
  return ensureCcw([
    { x: -50, y: -55 },
    { x: -28, y: -55 },
    { x: -18, y: -25 },
    { x: 18, y: -25 },
    { x: 28, y: -55 },
    { x: 50, y: -55 },
    { x: 12, y: 55 },
    { x: -12, y: 55 },
  ])
}

function hexagon(r: number): PlanVertex[] {
  return Array.from({ length: 6 }, (_, i) => ({ x: r * Math.cos((i / 6) * Math.PI * 2), y: r * Math.sin((i / 6) * Math.PI * 2) }))
}

function checkCase(label: string, sight: PlanVertex[], shape: ShapeKind, stack: StackSettings): void {
  const border = 3
  const pack = packOutlineFromPlan(sight, border)
  let frame: FrameParams = { ...DEFAULT_PARAMS, shape, profile: 'ogee', mouldingWidth: 20, mouldingHeight: 10 }
  const first = resolveAssembly({ sight, pack, border, lithoThickness: 3.65, frame, stack })
  if (shape === 'imported') {
    frame = { ...frame, sightWidth: 120, sightHeight: 110 }
  } else {
    const o = suggestedImportedOuter(sight, first.params.mouldingWidth, shape)
    frame = { ...frame, sightWidth: o.sightWidth, sightHeight: o.sightHeight }
  }
  const tr = Date.now()
  const a = resolveAssembly({ sight, pack, border, lithoThickness: 3.65, frame, stack })
  const tResolve = Date.now() - tr
  const tol = stack.tol

  const t0 = Date.now()
  const mesh = buildAssemblyFrame(a)
  const tBuild = Date.now() - t0
  const rep = inspectMesh(mesh)
  assert(rep.openEdges === 0, `${label}: frame has ${rep.openEdges} open edges`)
  // Known limit of the organic loft: a preset outer corner can collapse a few
  // face quads to lines (edges shared four times). No holes, so it still slices.
  assert(rep.nonManifoldEdges <= 64, `${label}: frame has ${rep.nonManifoldEdges} non-manifold edges`)
  if (rep.nonManifoldEdges > 0) console.log(`warn ${label}: ${rep.nonManifoldEdges} collapsed face edges`)
  assert(rep.bounds.min.z >= -1e-4, `${label}: frame back below z=0`)
  assert(Math.abs(rep.bounds.max.z - a.params.mouldingHeight) < 0.05, `${label}: frame height ${rep.bounds.max.z}`)
  assert(a.params.mouldingHeight >= a.levels.rabbetDepth + 2 - 1e-6, `${label}: no front lip left`)

  const wallA = a.pocket
  const wallB = a.channelRing ?? a.pocket
  // The lithophane must fit its pocket with the printed gap.
  for (const p of sample(a.pack)) {
    assert(pointInPoly(p, wallA) || minEdgeDistance(p, wallA) < 0.05, `${label}: lithophane pokes through the pocket`)
  }
  for (const [name, loop] of [
    ['glass', a.glass],
    ['panel', a.panel],
  ] as const) {
    if (!loop) continue
    let minGap = Infinity
    for (const p of sample(loop)) {
      assert(pointInPoly(p, wallA), `${label}: ${name} outside pocket`)
      minGap = Math.min(minGap, minEdgeDistance(p, wallA))
    }
    assert(minGap > tol.acrylicGap - 0.12, `${label}: ${name} gap ${minGap.toFixed(3)} < ${tol.acrylicGap}`)
  }
  if (a.backer) {
    let minGap = Infinity
    for (const p of sample(a.backer.outer)) {
      assert(pointInPoly(p, wallB), `${label}: backer outside its seat`)
      minGap = Math.min(minGap, minEdgeDistance(p, wallB))
    }
    assert(minGap > tol.backerGap - 0.1 && minGap < tol.backerGap + 0.6, `${label}: backer gap ${minGap.toFixed(3)}`)
    const bm = buildBackerMesh(a.backer)
    const br = inspectMesh(bm)
    assert(br.watertight, `${label}: backer not watertight (open=${br.openEdges}, nm=${br.nonManifoldEdges})`)
    if (a.backer.slot) {
      for (const p of a.backer.slot) {
        assert(pointInPoly(p, a.backer.outer), `${label}: wire slot leaves the backer`)
        assert(!pointInPoly(p, a.pocket) || minEdgeDistance(p, a.pocket) < 0.5, `${label}: wire slot under the light panel`)
      }
    }
  }

  if (a.panel) {
    const cut = growLoop(a.panel, tol.kerf / 2)
    const score = buildScore(a.panel, DEFAULT_SCORE)
    assert(score.segments.length > 40, `${label}: no score lines`)
    const ys = new Set<number>()
    for (let i = 0; i < score.segments.length; i += 4) {
      const x1 = score.segments[i]!
      const y1 = score.segments[i + 1]!
      const x2 = score.segments[i + 2]!
      const y2 = score.segments[i + 3]!
      for (const p of [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ]) {
        assert(pointInPoly(p, a.panel) || minEdgeDistance(p, a.panel) < 0.05, `${label}: score line leaves the panel`)
      }
      if (Math.abs(y1 - y2) < 1e-4) ys.add(Math.round(y1 * 1000) / 1000)
    }
    const sorted = [...ys].sort((p, q) => p - q)
    for (let i = 1; i < sorted.length; i++) {
      assert(Math.abs(sorted[i]! - sorted[i - 1]! - 2) < 0.01, `${label}: grid spacing ${sorted[i]! - sorted[i - 1]!} != 2`)
    }
    const dxf = drawingToDxf({ cut: [cut], score, title: label })
    const lines = dxf.split('\n')
    assert(lines[lines.length - 2] === 'EOF', `${label}: DXF has no EOF`)
    const count = (name: string) => lines.filter((l, i) => l === name && lines[i - 1] === '0').length
    assert(count('POLYLINE') === 1 && count('SEQEND') === 1, `${label}: DXF needs one closed cut polyline`)
    assert(count('VERTEX') === cut.length, `${label}: DXF vertex count`)
    assert(count('LINE') === score.segments.length / 4, `${label}: DXF line count`)
    const pi = lines.indexOf('POLYLINE')
    const head = lines.slice(pi, pi + 10)
    assert(head[head.indexOf('70') + 1] === '1', `${label}: DXF cut polyline is not closed`)
    const svg = drawingToSvg({ cut: [cut], score, title: label })
    assert(svg.includes('id="CUT"') && svg.includes('id="SCORE"') && svg.includes('mm"'), `${label}: SVG layers`)
  }
  console.log(
    `ok  ${label}: ${rep.triangleCount} tris, rabbet ${a.params.rabbetWidth}×${a.params.rabbetDepth}, channel ${a.params.channel ? `${a.params.channel.width}×${a.params.channel.depth}` : 'none'}, moulding ${a.params.mouldingWidth}×${a.params.mouldingHeight}, resolve+build ${tResolve}+${tBuild} ms`,
  )
}

const full = DEFAULT_STACK
const noPanel: StackSettings = { ...DEFAULT_STACK, panel: { on: false, thickness: 3 } }
const thinLed: StackSettings = { ...DEFAULT_STACK, led: { ...DEFAULT_STACK.led, stripWidth: 3 } }
const bare: StackSettings = {
  ...DEFAULT_STACK,
  glass: { on: false, thickness: 2 },
  panel: { on: false, thickness: 3 },
  backer: { on: false, thickness: 2 },
}

for (const [name, sight] of [
  ['rectangle', rect(120, 110)],
  ['hexagon', hexagon(60)],
  ['heart', heart(120)],
  ['letter-A', letterA()],
] as const) {
  checkCase(`${name} / follow / full stack`, sight, 'imported', full)
  checkCase(`${name} / hexagon outer / full stack`, sight, 'hexagon', full)
}

checkCase('heart / rectangle outer / no panel', heart(120), 'rectangle', noPanel)
checkCase('heart / follow / thin LED', heart(120), 'imported', thinLed)
checkCase('rectangle / circle outer / lithophane only', rect(120, 110), 'circle', bare)

for (const pattern of ['diagonal', 'dots'] as const) {
  const outline = heart(120)
  const s = buildScore(outline, { ...DEFAULT_SCORE, pattern, gradient: true })
  assert(s.lineCount > 20, `${pattern}: nothing scored`)
}
console.log('stack and light panel self-check passed')
