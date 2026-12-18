import type { AssemblyInput } from '../frame/geom/assembly.ts'
import type { PlanVertex } from '../frame/geom/types.ts'
import type { ScoreSettings } from '../panel/scoreGrid.ts'
import {
  runGeomJob,
  type AssemblyResult,
  type GeomRequest,
  type GeomResponse,
  type ScoreJobResult,
} from './geomJob.ts'

type Pending = {
  resolve: (r: AssemblyResult | ScoreJobResult) => void
  reject: (e: Error) => void
  onPhase?: (phase: string) => void
}

let worker: Worker | null = null
let workerFailed = false
let nextId = 1
const pending = new Map<number, Pending>()

function getWorker(): Worker | null {
  if (workerFailed) return null
  if (worker) return worker
  try {
    worker = new Worker(new URL('./geom.worker.ts', import.meta.url), { type: 'module' })
    worker.addEventListener('message', (e: MessageEvent<GeomResponse>) => {
      const msg = e.data
      const p = pending.get(msg.id)
      if (!p) return
      if (msg.kind === 'progress') {
        p.onPhase?.(msg.phase)
        return
      }
      pending.delete(msg.id)
      if (msg.kind === 'error') p.reject(new Error(msg.message))
      else p.resolve(msg)
    })
    worker.addEventListener('error', () => {
      workerFailed = true
      worker?.terminate()
      worker = null
      for (const [, p] of pending) p.reject(new Error('The geometry worker stopped.'))
      pending.clear()
    })
    return worker
  } catch {
    workerFailed = true
    return null
  }
}

function run(req: GeomRequest, onPhase?: (phase: string) => void): Promise<AssemblyResult | ScoreJobResult> {
  const w = getWorker()
  if (!w) {
    // Main-thread fallback: same code, UI blocks while it runs.
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          resolve(runGeomJob(req, (phase) => onPhase?.(phase)))
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }, 0)
    })
  }
  return new Promise((resolve, reject) => {
    pending.set(req.id, { resolve, reject, onPhase })
    w.postMessage(req)
  })
}

export function geomUsesWorker(): boolean {
  return getWorker() != null
}

export async function buildAssemblyAsync(
  input: AssemblyInput,
  autoOuter: boolean,
  onPhase?: (phase: string) => void,
): Promise<AssemblyResult> {
  return (await run({ kind: 'assembly', id: nextId++, input, autoOuter }, onPhase)) as AssemblyResult
}

export async function buildScoreAsync(outline: PlanVertex[], settings: ScoreSettings): Promise<ScoreJobResult> {
  return (await run({ kind: 'score', id: nextId++, outline, settings })) as ScoreJobResult
}
