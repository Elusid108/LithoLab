import { loopBounds } from '../frame/geom/plan.ts'
import type { PlanVertex } from '../frame/geom/types.ts'
import type { ScoreResult } from './scoreGrid.ts'

export interface LaserDrawing {
  /** Closed cut loops, already kerf-compensated (mm, y up). */
  cut: PlanVertex[][]
  score?: ScoreResult | null
  title: string
}

function f(n: number): string {
  return (Math.round(n * 1000) / 1000).toString()
}

/**
 * ASCII DXF (R12 / AC1009), millimetres. Layer CUT (red) holds the outline,
 * layer SCORE (blue) the scoring, so laser software can set power per layer.
 */
export function drawingToDxf(d: LaserDrawing): string {
  const o: string[] = []
  const add = (...pairs: (string | number)[]) => {
    for (const p of pairs) o.push(String(p))
  }
  add(0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1009', 9, '$INSUNITS', 70, 4, 9, '$MEASUREMENT', 70, 1, 0, 'ENDSEC')
  add(0, 'SECTION', 2, 'TABLES', 0, 'TABLE', 2, 'LAYER', 70, 2)
  add(0, 'LAYER', 2, 'CUT', 70, 0, 62, 1, 6, 'CONTINUOUS')
  add(0, 'LAYER', 2, 'SCORE', 70, 0, 62, 5, 6, 'CONTINUOUS')
  add(0, 'ENDTAB', 0, 'ENDSEC')
  add(0, 'SECTION', 2, 'ENTITIES')
  for (const loop of d.cut) {
    add(0, 'POLYLINE', 8, 'CUT', 62, 1, 66, 1, 70, 1)
    for (const p of loop) add(0, 'VERTEX', 8, 'CUT', 10, f(p.x), 20, f(p.y), 30, 0)
    add(0, 'SEQEND', 8, 'CUT')
  }
  const s = d.score
  if (s) {
    for (let i = 0; i < s.segments.length; i += 4) {
      add(0, 'LINE', 8, 'SCORE', 62, 5, 10, f(s.segments[i]!), 20, f(s.segments[i + 1]!), 30, 0)
      add(11, f(s.segments[i + 2]!), 21, f(s.segments[i + 3]!), 31, 0)
    }
    for (let i = 0; i < s.dots.length; i += 2) {
      add(0, 'CIRCLE', 8, 'SCORE', 62, 5, 10, f(s.dots[i]!), 20, f(s.dots[i + 1]!), 30, 0, 40, f(s.dotRadius))
    }
  }
  add(0, 'ENDSEC', 0, 'EOF')
  return o.join('\n') + '\n'
}

export function drawingBounds(d: LaserDrawing): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const loop of d.cut) {
    const b = loopBounds(loop)
    minX = Math.min(minX, b.minX)
    minY = Math.min(minY, b.minY)
    maxX = Math.max(maxX, b.maxX)
    maxY = Math.max(maxY, b.maxY)
  }
  return { minX, minY, maxX, maxY }
}

/** SVG in millimetres (y flipped so the drawing reads the same as the DXF). */
export function drawingToSvg(d: LaserDrawing, opts: { pad?: number; preview?: boolean } = {}): string {
  const b = drawingBounds(d)
  const pad = opts.pad ?? 1
  const w = b.maxX - b.minX + 2 * pad
  const h = b.maxY - b.minY + 2 * pad
  const X = (x: number) => f(x - b.minX + pad)
  const Y = (y: number) => f(b.maxY - y + pad)
  const sw = opts.preview ? Math.max(0.12, Math.max(w, h) / 900) : 0.1
  const size = opts.preview ? '' : ` width="${f(w)}mm" height="${f(h)}mm"`
  const o: string[] = []
  o.push(`<svg xmlns="http://www.w3.org/2000/svg"${size} viewBox="0 0 ${f(w)} ${f(h)}">`)
  o.push(`<title>${d.title.replace(/[<&>]/g, '')}</title>`)
  const s = d.score
  if (s && (s.segments.length || s.dots.length)) {
    o.push(`<g id="SCORE" fill="none" stroke="#0000ff" stroke-width="${f(sw)}">`)
    if (s.segments.length) {
      const parts: string[] = []
      for (let i = 0; i < s.segments.length; i += 4) {
        parts.push(`M${X(s.segments[i]!)} ${Y(s.segments[i + 1]!)}L${X(s.segments[i + 2]!)} ${Y(s.segments[i + 3]!)}`)
      }
      o.push(`<path d="${parts.join('')}"/>`)
    }
    for (let i = 0; i < s.dots.length; i += 2) {
      o.push(`<circle cx="${X(s.dots[i]!)}" cy="${Y(s.dots[i + 1]!)}" r="${f(s.dotRadius)}"/>`)
    }
    o.push('</g>')
  }
  o.push(`<g id="CUT" fill="none" stroke="#ff0000" stroke-width="${f(sw * 1.6)}">`)
  for (const loop of d.cut) {
    o.push(`<path d="M${loop.map((p) => `${X(p.x)} ${Y(p.y)}`).join('L')}Z"/>`)
  }
  o.push('</g></svg>')
  return o.join('\n')
}
