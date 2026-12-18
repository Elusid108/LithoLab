import {
  buildAssemblyFrame,
  buildBackerMesh,
  resolveAssembly,
  type Assembly,
  type AssemblyInput,
} from '../frame/geom/assembly.ts'
import { isPolygonalOutline } from '../frame/geom/plan.ts'
import { suggestedImportedOuter, validateImportedOuter } from '../frame/geom/rectFrame.ts'
import { meshToPositions } from '../frame/geom/stl.ts'
import type { PlanVertex } from '../frame/geom/types.ts'
import { inspectMesh } from '../frame/geom/validate.ts'
import { buildScore, type ScoreResult, type ScoreSettings } from '../panel/scoreGrid.ts'

export type GeomRequest =
  | { kind: 'assembly'; id: number; input: AssemblyInput; autoOuter?: boolean }
  | { kind: 'score'; id: number; outline: PlanVertex[]; settings: ScoreSettings }

export interface AssemblyResult {
  kind: 'assembly'
  id: number
  assembly: Assembly
  frame: Float32Array | null
  frameTriangles: number
  frameWatertight: boolean
  smooth: boolean
  backer: Float32Array | null
  issues: string[]
}

export interface ScoreJobResult {
  kind: 'score'
  id: number
  score: ScoreResult
}

export type GeomProgress = { kind: 'progress'; id: number; phase: string }
export type GeomError = { kind: 'error'; id: number; message: string }
export type GeomResponse = AssemblyResult | ScoreJobResult | GeomProgress | GeomError

/** Runs on the worker (or the main thread as a fallback). */
export function runGeomJob(req: GeomRequest, progress: (phase: string) => void): AssemblyResult | ScoreJobResult {
  if (req.kind === 'score') {
    progress('Scoring light panel…')
    return { kind: 'score', id: req.id, score: buildScore(req.outline, req.settings) }
  }
  progress('Fitting the stack…')
  const assembly = resolveAssembly(req.input)
  const issues: string[] = []
  if (req.autoOuter && assembly.params.shape !== 'imported') {
    const fit = suggestedImportedOuter(assembly.sight, assembly.params.mouldingWidth, assembly.params.shape)
    assembly.params.sightWidth = Math.ceil(fit.sightWidth * 2) / 2
    assembly.params.sightHeight = Math.ceil(fit.sightHeight * 2) / 2
  }
  if (assembly.params.shape !== 'imported') {
    issues.push(...validateImportedOuter(assembly.params, assembly.sight).map((i) => i.message))
  }
  let frame: Float32Array | null = null
  let frameTriangles = 0
  let frameWatertight = false
  if (issues.length === 0) {
    progress('Building frame…')
    try {
      const mesh = buildAssemblyFrame(assembly)
      const report = inspectMesh(mesh)
      frameTriangles = report.triangleCount
      frameWatertight = report.openEdges === 0
      if (!frameWatertight) issues.push('The frame mesh has open edges. Try a different profile or moulding size.')
      frame = meshToPositions(mesh)
    } catch (err) {
      issues.push(err instanceof Error ? err.message : 'Could not build the frame.')
    }
  }
  let backer: Float32Array | null = null
  if (assembly.backer) {
    progress('Building backer…')
    backer = meshToPositions(buildBackerMesh(assembly.backer))
  }
  return {
    kind: 'assembly',
    id: req.id,
    assembly,
    frame,
    frameTriangles,
    frameWatertight,
    smooth: assembly.params.shape === 'circle' || !isPolygonalOutline(assembly.sight),
    backer,
    issues,
  }
}

export function transferablesOf(res: AssemblyResult | ScoreJobResult): Transferable[] {
  if (res.kind === 'score') return [res.score.segments.buffer, res.score.dots.buffer]
  const out: Transferable[] = []
  if (res.frame) out.push(res.frame.buffer)
  if (res.backer) out.push(res.backer.buffer)
  return out
}
