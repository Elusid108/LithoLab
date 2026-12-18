import { runGeomJob, transferablesOf, type GeomRequest, type GeomResponse } from './geomJob.ts'

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<GeomRequest>) => void) | null
  postMessage: (msg: GeomResponse, transfer?: Transferable[]) => void
}

ctx.onmessage = (e) => {
  const req = e.data
  try {
    const res = runGeomJob(req, (phase) => ctx.postMessage({ kind: 'progress', id: req.id, phase }))
    ctx.postMessage(res, transferablesOf(res))
  } catch (err) {
    ctx.postMessage({ kind: 'error', id: req.id, message: err instanceof Error ? err.message : String(err) })
  }
}
