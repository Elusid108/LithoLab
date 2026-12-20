import JSZip from 'jszip'
import {
  buildBambuProject,
  buildPlain3mf,
  describeBambuTemplate,
  flipFaceDown,
  mapLithoLayers,
  matchTemplateFilaments,
  parseBinaryStl,
  type BambuTemplate,
  type Filament,
  type LayerFile,
  type Plate,
} from '../export/threeMf.ts'
import { initBambuTemplateUi, loadBambuTemplate } from '../export/templateStore.ts'
import { initResetMenu } from '../resetMenu.ts'
import {
  DEFAULT_STACK,
  FIT_PRESETS,
  growLoop,
  loopSize,
  stackLevels,
  type AssemblyInput,
  type FitPreset,
  type StackSettings,
} from '../frame/geom/assembly.ts'
import { ensureCcw, largestLoop, loopBounds } from '../frame/geom/plan.ts'
import { buildProfile } from '../frame/geom/profiles.ts'
import { positionsToBinaryStl } from '../frame/geom/stl.ts'
import {
  DEFAULT_PARAMS,
  PROFILE_DEFS,
  PROFILE_GROUPS,
  isRadiusShape,
  type FrameParams,
  type PlanVertex,
  type ProfileId,
  type ShapeKind,
} from '../frame/geom/types.ts'
import { LAYER_ORDER, StackViewer, type LayerId, type ViewMode } from '../frame/preview/viewer.ts'
import { renderProfileSketch } from '../frame/ui/profileSketch.ts'
import { lithoBridge } from '../litho/bridge.ts'
import { buildExportZip, exportDownload, getLithoArtwork, getLithoOutline, lithoPreviewsReady, lithoSlots, type LithoExport } from '../litho/main.ts'
import { downloadBlob, safeFileName } from '../litho/util/fileName.ts'
import { drawingToDxf, drawingToSvg, type LaserDrawing } from '../panel/laserFile.ts'
import { DEFAULT_ROUTER, buildRouterJob, routerSetupSheet, routerToDxf, routerToSvg, type RouterJob, type RouterSettings } from '../panel/routerFile.ts'
import { DEFAULT_SCORE, type ScoreResult, type ScoreSettings } from '../panel/scoreGrid.ts'
import { buildAssemblyAsync, buildScoreAsync } from './geomClient.ts'
import type { AssemblyResult } from './geomJob.ts'

interface FrameSettings {
  shape: ShapeKind
  autoOuter: boolean
  /** Outer width, or the radius for hexagon / octagon / circle. */
  outerW: number
  outerH: number
  mouldingWidth: number
  mouldingHeight: number
  profile: ProfileId
  lipWidth: number
  faceDepth: number
}

interface Lightbox {
  frame: FrameSettings
  stack: StackSettings
  score: ScoreSettings
  router: RouterSettings
}

type StageView = 'editor' | 'laser' | ViewMode

const STORE_KEY = 'litholab.lightbox.v1'

const LAYERS: Record<LayerId, { name: string; color: string; file: string }> = {
  frame: { name: 'Frame', color: '#4a3f47', file: 'STL' },
  glass: { name: 'Front glass', color: '#bfe0ea', file: 'DXF' },
  litho: { name: 'Lithophane', color: '#f3efe6', file: 'STL' },
  panel: { name: 'Light panel', color: '#d6eef2', file: 'DXF' },
  led: { name: 'LED channel', color: '#f2b24a', file: '' },
  backer: { name: 'Backer', color: '#2b2629', file: 'STL' },
}

function defaults(): Lightbox {
  return {
    frame: {
      shape: 'imported',
      autoOuter: true,
      outerW: 140,
      outerH: 180,
      mouldingWidth: 14,
      mouldingHeight: 20,
      profile: 'flat',
      lipWidth: 5,
      faceDepth: 0.7,
    },
    stack: structuredClone(DEFAULT_STACK),
    score: { ...DEFAULT_SCORE },
    router: { ...DEFAULT_ROUTER },
  }
}

/** Copy known keys of `src` onto `dst` when the types match (tolerates old or partial project data). */
function mergeInto(dst: Record<string, unknown>, src: unknown): void {
  if (!src || typeof src !== 'object') return
  const s = src as Record<string, unknown>
  for (const key of Object.keys(dst)) {
    const cur = dst[key]
    const next = s[key]
    if (next === undefined || next === null) continue
    if (cur && typeof cur === 'object') mergeInto(cur as Record<string, unknown>, next)
    else if (typeof cur === typeof next && (typeof next !== 'number' || Number.isFinite(next))) dst[key] = next
  }
}

let lb: Lightbox = defaults()
let layer: LayerId = 'litho'
let view: StageView = 'editor'
const hiddenLayers = new Set<LayerId>()

let viewer: StackViewer | null = null
let last: AssemblyResult | null = null
let lastScore: ScoreResult | null = null
let lastKey = ''
let lastScoreKey = ''
let buildTimer = 0
let running: Promise<void> | null = null
let dirty = false
let readingLitho = false
let lithoName = 'MyLithophane'

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const fmt = (n: number, d = 1): string => (Math.round(n * 10 ** d) / 10 ** d).toFixed(d)

function getPath(path: string): unknown {
  let o: unknown = lb
  for (const k of path.split('.')) o = (o as Record<string, unknown>)[k]
  return o
}

function setPath(path: string, value: unknown): void {
  const keys = path.split('.')
  let o = lb as unknown as Record<string, unknown>
  for (let i = 0; i < keys.length - 1; i++) o = o[keys[i]!] as Record<string, unknown>
  o[keys[keys.length - 1]!] = value
}

/* ---------- lithophane hand-off ---------- */

interface LithoShape {
  sight: PlanVertex[]
  pack: PlanVertex[]
  border: number
  thickness: number
  name: string
}

function readLitho(): LithoShape | null {
  readingLitho = true
  try {
    const o = getLithoOutline()
    if (!o) return null
    const outer = largestLoop(o.outerPolygonMm)
    const sil = largestLoop(o.silhouettePolygonMm)
    if (!outer || !sil || outer.length < 3 || sil.length < 3) return null
    const cx = o.widthMm / 2
    const cy = o.heightMm / 2
    // Editor polygons are y-down from the top-left corner; geometry wants centred, y-up, CCW.
    const conv = (loop: PlanVertex[]): PlanVertex[] => ensureCcw(loop.map((p) => ({ x: p.x - cx, y: cy - p.y })))
    return { sight: conv(outer), pack: conv(sil), border: o.border, thickness: o.thickness, name: o.name }
  } catch {
    return null
  } finally {
    readingLitho = false
  }
}

function frameParams(): FrameParams {
  const f = lb.frame
  return {
    ...DEFAULT_PARAMS,
    shape: f.shape,
    sightWidth: f.outerW,
    sightHeight: isRadiusShape(f.shape) ? f.outerW * 2 : f.outerH,
    mouldingWidth: f.mouldingWidth,
    mouldingHeight: f.mouldingHeight,
    profile: f.profile,
    lipWidth: f.lipWidth,
    faceDepth: f.faceDepth,
  }
}

/* ---------- build pipeline ---------- */

function setStatus(text: string, busy = false): void {
  const el = $('stageStatus')
  el.textContent = text
  el.classList.toggle('busy', busy)
}

export function scheduleBuild(delay = 350): void {
  window.clearTimeout(buildTimer)
  buildTimer = window.setTimeout(() => void requestBuild(), delay)
}

function requestBuild(): Promise<void> {
  if (running) {
    dirty = true
    return running
  }
  running = (async () => {
    try {
      do {
        dirty = false
        await buildOnce()
      } while (dirty)
    } finally {
      running = null
    }
  })()
  return running
}

async function buildOnce(): Promise<void> {
  const litho = readLitho()
  if (!litho) {
    setStatus('Set a lithophane size to build the frame.')
    return
  }
  lithoName = litho.name
  const input: AssemblyInput = {
    sight: litho.sight,
    pack: litho.pack,
    border: litho.border,
    lithoThickness: litho.thickness,
    frame: frameParams(),
    stack: lb.stack,
  }
  const key = JSON.stringify([input, lb.frame.autoOuter])
  if (key !== lastKey) {
    setStatus('Fitting the stack…', true)
    try {
      const res = await buildAssemblyAsync(input, lb.frame.autoOuter, (phase) => setStatus(phase, true))
      last = res
      lastKey = key
      lastScoreKey = ''
      if (lb.frame.autoOuter && res.assembly.params.shape !== 'imported') {
        lb.frame.outerW = res.assembly.params.sightWidth
        lb.frame.outerH = res.assembly.params.sightHeight
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Could not build the frame.')
      return
    }
  }
  if (!last) return
  const panel = last.assembly.panel
  const scoreKey = panel ? JSON.stringify([lb.score, panel.length, loopBounds(panel)]) + lastKey.length : ''
  if (scoreKey !== lastScoreKey) {
    lastScoreKey = scoreKey
    lastScore = null
    if (panel) {
      setStatus('Scoring light panel…', true)
      try {
        lastScore = (await buildScoreAsync(panel, lb.score)).score
      } catch {
        lastScore = null
      }
    }
  }
  showResult()
  saveLocal()
}

/* ---------- drawings and files ---------- */

function kerfLoop(loop: PlanVertex[]): PlanVertex[] {
  return growLoop(loop, Math.max(0, lb.stack.tol.kerf) / 2)
}

function panelDrawing(): LaserDrawing | null {
  const p = last?.assembly.panel
  if (!p) return null
  return { cut: [kerfLoop(p)], score: lastScore, title: `${lithoName} light panel` }
}

function glassDrawing(): LaserDrawing | null {
  const g = last?.assembly.glass
  if (!g) return null
  return { cut: [kerfLoop(g)], title: `${lithoName} front glass` }
}

function routerJob(): RouterJob | null {
  if (!last) return null
  try {
    return buildRouterJob(last.assembly, lb.router, `${lithoName} frame`)
  } catch {
    return null
  }
}

function textBlob(text: string, type: string): Blob {
  return new Blob([text], { type })
}

function assemblyNotes(): string {
  if (!last) return ''
  const a = last.assembly
  const s = lb.stack
  const t = s.tol
  const lines: string[] = []
  const size = (loop: PlanVertex[] | null): string => {
    if (!loop) return '-'
    const z = loopSize(loop)
    return `${fmt(z.width)} x ${fmt(z.height)} mm`
  }
  lines.push(`${lithoName} - light box assembly`, '')
  lines.push('Stack, front to back (all parts drop in from the back of the frame):')
  let n = 1
  if (a.glass) lines.push(`${n++}. Front glass, ${fmt(s.glass.thickness)} mm sheet, ${size(a.glass)}  -> laser/front-glass.dxf`)
  lines.push(`${n++}. Lithophane, ${fmt(a.levels.litho[1] - a.levels.litho[0], 2)} mm thick, picture side toward the front`)
  if (a.panel) {
    lines.push(`${n++}. Light panel, ${fmt(s.panel.thickness)} mm clear acrylic, ${size(a.panel)}  -> laser/light-panel.dxf`)
    lines.push('   Scored side faces the backer (away from the lithophane).')
    lines.push(
      `   LED strip: about ${Math.ceil(a.ledLength)} mm of ${fmt(s.led.stripWidth)} mm strip, standing on edge in the channel, LEDs facing the acrylic edge.`,
    )
  }
  if (a.backer) lines.push(`${n++}. Backer / light blocker, ${fmt(s.backer.thickness)} mm, press fit  -> stl/backer.stl (print in opaque filament)`)
  lines.push('', `Frame: stl/frame.stl, moulding ${fmt(a.params.mouldingWidth)} x ${fmt(a.params.mouldingHeight)} mm, rabbet ${fmt(a.params.rabbetDepth, 2)} mm deep.`)
  lines.push('', 'To rout or mill the frame instead of printing it, use cnc/frame-router.dxf and cnc/frame-router.txt.')
  lines.push('', 'Laser file layers:', '  CUT (red)    cut through', '  SCORE (blue) light engrave / score, do not cut through')
  if (a.panel && lastScore) lines.push(`  Scoring: ${lb.score.pattern}, ${fmt(lb.score.spacing, 2)} mm spacing, ${fmt(lb.score.margin)} mm margin.`)
  lines.push('', `Tolerances per side (${s.fit} fit): printed ${t.printedGap} mm, acrylic ${t.acrylicGap} mm, backer ${t.backerGap} mm.`)
  lines.push(`Depth slack ${t.depthSlack} mm. Laser kerf ${t.kerf} mm (cut outlines are grown by half of it).`)
  for (const note of [...a.notes, ...last.issues]) lines.push('', `Note: ${note}`)
  return lines.join('\n') + '\n'
}

async function extraFiles(): Promise<Record<string, Blob>> {
  window.clearTimeout(buildTimer)
  await requestBuild()
  const out: Record<string, Blob> = {}
  if (!last) return out
  if (last.frame) out['stl/frame.stl'] = new Blob([positionsToBinaryStl(last.frame, 'LithoLab frame')], { type: 'model/stl' })
  if (last.backer) out['stl/backer.stl'] = new Blob([positionsToBinaryStl(last.backer, 'LithoLab backer')], { type: 'model/stl' })
  const pd = panelDrawing()
  if (pd) {
    out['laser/light-panel.dxf'] = textBlob(drawingToDxf(pd), 'application/dxf')
    out['laser/light-panel.svg'] = textBlob(drawingToSvg(pd), 'image/svg+xml')
  }
  const gd = glassDrawing()
  if (gd) {
    out['laser/front-glass.dxf'] = textBlob(drawingToDxf(gd), 'application/dxf')
    out['laser/front-glass.svg'] = textBlob(drawingToSvg(gd), 'image/svg+xml')
  }
  const rj = routerJob()
  if (rj) {
    out['cnc/frame-router.dxf'] = textBlob(routerToDxf(rj), 'application/dxf')
    out['cnc/frame-router.svg'] = textBlob(routerToSvg(rj), 'image/svg+xml')
    out['cnc/frame-router.txt'] = textBlob(routerSetupSheet(rj, lb.frame.profile === 'flat'), 'text/plain')
  }
  out['assembly.txt'] = textBlob(assemblyNotes(), 'text/plain')
  return out
}

async function downloadOne(kind: string): Promise<void> {
  const files = await extraFiles()
  const base = safeFileName(lithoName)
  const pick: Record<string, [string, string]> = {
    'frame-stl': ['stl/frame.stl', `${base}-frame.stl`],
    'router-dxf': ['cnc/frame-router.dxf', `${base}-frame-router.dxf`],
    'router-svg': ['cnc/frame-router.svg', `${base}-frame-router.svg`],
    'router-txt': ['cnc/frame-router.txt', `${base}-frame-router.txt`],
    'backer-stl': ['stl/backer.stl', `${base}-backer.stl`],
    'panel-dxf': ['laser/light-panel.dxf', `${base}-light-panel.dxf`],
    'panel-svg': ['laser/light-panel.svg', `${base}-light-panel.svg`],
    'glass-dxf': ['laser/front-glass.dxf', `${base}-front-glass.dxf`],
    'glass-svg': ['laser/front-glass.svg', `${base}-front-glass.svg`],
  }
  const p = pick[kind]
  const blob = p ? files[p[0]] : undefined
  if (!p || !blob) {
    setStatus('That part is not available. Check the notes for this layer.')
    return
  }
  downloadBlob(blob, p[1])
}

/** How the 3D-printed parts come in the download. */
type DownloadFormat = 'stl' | '3mf' | 'bambu'
const FORMAT_KEY = 'litholab.downloadFormat'

function savedFormat(): DownloadFormat {
  try {
    const v = localStorage.getItem(FORMAT_KEY)
    if (v === 'stl' || v === '3mf' || v === 'bambu') return v
  } catch {
    /* ignore */
  }
  return 'stl'
}

/** The ZIP as it always was: the printable parts as separate STL files in stl/. */
async function downloadStlZip(): Promise<void> {
  if (lithoPreviewsReady()) {
    await exportDownload()
    return
  }
  const files = await extraFiles()
  const zip = new JSZip()
  for (const [name, blob] of Object.entries(files)) zip.file(name, blob)
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
  downloadBlob(blob, `${safeFileName(lithoName)}-frame-and-laser.zip`)
  setStatus('Downloaded frame and laser files. Generate previews to include the lithophane STLs.')
}

/** Filament for the backer and frame plates: its own slot, so it never clashes with a lithophane colour. */
const FRAME_FILAMENT: Filament = { color: '#2B2629', kind: 'basic', name: 'Frame and backer' }

/**
 * Project-wide print settings for the lithophane, on top of the template's process: solid, two
 * walls, every layer a shell layer, and a plain prime tower. Layer height and first layer height
 * are added from the lithophane settings.
 */
const LITHO_PROCESS: Record<string, string> = {
  wall_loops: '2',
  top_shell_layers: '999',
  bottom_shell_layers: '999',
  bottom_surface_pattern: 'monotonicline',
  sparse_infill_density: '100%',
  sparse_infill_pattern: 'zig-zag',
  skin_infill_density: '100%',
  skeleton_infill_density: '100%',
  prime_tower_rib_wall: '0',
}

/** The backer and frame are ordinary parts: usual settings for the template's nozzle size. */
function structuralPart(template: BambuTemplate): Record<string, string> {
  const d = template.settings.nozzle_diameter
  const fine = (Number(Array.isArray(d) ? d[0] : d) || 0.4) <= 0.25
  return {
    layer_height: fine ? '0.1' : '0.2',
    wall_loops: fine ? '4' : '2',
    top_shell_layers: fine ? '7' : '5',
    bottom_shell_layers: fine ? '5' : '3',
    bottom_surface_pattern: 'monotonic',
    sparse_infill_density: '15%',
    sparse_infill_pattern: 'grid',
    skin_infill_density: '15%',
    skeleton_infill_density: '15%',
  }
}

/** The download ZIP with its printable parts read back out, grouped the way they print. */
interface Printables {
  zip: JSZip
  base: string
  /** Null when previews have not been generated: there is no lithophane to export. */
  litho: LithoExport | null
  hasLayers: boolean
  plates: Plate[]
  filaments: Filament[]
}

/**
 * Builds the usual ZIP and reads its STLs back as plates: lithophane, backer and frame, each with
 * its filament slot. `template` (Bambu Studio only) sets the print settings of backer and frame.
 */
async function collectPrintables(template: BambuTemplate | null): Promise<Printables | null> {
  let zip: JSZip
  let litho: LithoExport | null = null
  let base = safeFileName(lithoName)
  if (lithoPreviewsReady()) {
    litho = await buildExportZip(true)
    if (!litho) return null
    base = litho.base
    zip = await JSZip.loadAsync(litho.zip)
  } else {
    zip = new JSZip()
    for (const [name, blob] of Object.entries(await extraFiles())) zip.file(name, blob)
  }
  const mesh = async (path: string): Promise<Float32Array | null> => {
    const entry = zip.file(path)
    return entry ? parseBinaryStl(await entry.async('arraybuffer')) : null
  }

  const plates: Plate[] = []
  let filaments: Filament[] = []
  const layers: LayerFile[] = []
  for (const entry of zip.file(/^stl\/layer-.*\.stl$/)) {
    layers.push({ name: entry.name.slice(4, -4), positions: parseBinaryStl(await entry.async('arraybuffer')) })
  }
  const hasLayers = layers.length > 0 && litho !== null
  if (hasLayers) {
    const mapped = mapLithoLayers(layers, litho!.slots)
    filaments = mapped.filaments
    plates.push({ name: 'Lithophane', objects: [{ name: base, parts: mapped.parts }] })
  }
  const backer = await mesh('stl/backer.stl')
  const frame = await mesh('stl/frame.stl')
  if (backer || frame) filaments.push(FRAME_FILAMENT)
  const slot = filaments.length
  const structural = (name: string, positions: Float32Array): Plate => ({
    name,
    objects: [{ name, parts: [{ name, positions, filament: slot }], ...(template ? { settings: structuralPart(template) } : {}) }],
  })
  if (backer) plates.push(structural('Backer', backer))
  // The frame prints face down, so the rabbet opens upward and needs no support.
  if (frame) plates.push(structural('Frame', flipFaceDown(frame)))
  return { zip, base, litho, hasLayers, plates, filaments }
}

/** "No Bambu PLA Matte preset in the template" notes for filaments written with a stand-in preset. */
function presetWarnings(template: BambuTemplate, filaments: Filament[]): string[] {
  const out = new Set<string>()
  matchTemplateFilaments(template, filaments).forEach((m, i) => {
    const f = filaments[i]!
    if (!m.exact) out.add(`${f.name ?? f.color} uses ${m.preset}: the template has no ${f.line ?? 'matching'} filament.`)
  })
  return [...out]
}

/**
 * "Download all files": the same ZIP every time (frame, laser and CNC files, notes, project,
 * originals); `format` decides how the printable parts are packed. STL: an stl/ folder. 3MF: one
 * plain .3mf for any slicer. Bambu: one Bambu Studio project, with lithophane, backer and frame
 * on their own plates and filaments and print settings already set.
 */
async function downloadAs(format: DownloadFormat): Promise<void> {
  const btn = $<HTMLButtonElement>('btnDownloadAll')
  const template = format === 'bambu' ? loadBambuTemplate() : null
  if (format === 'bambu' && !template) {
    setStatus('Choose a Bambu Studio template in Settings first: a project saved from your Bambu Studio.')
    ;(window as unknown as { openSettings?: () => void }).openSettings?.()
    return
  }
  const label = format === 'bambu' ? 'Bambu Studio' : '3MF'
  btn.disabled = true
  try {
    if (format === 'stl') {
      await downloadStlZip()
      return
    }
    const p = await collectPrintables(template)
    if (!p) return
    if (p.plates.length === 0) {
      setStatus('Nothing printable to export yet. Check the notes for each layer.')
      return
    }
    const { zip, base, litho, plates, filaments } = p
    setStatus(format === 'bambu' ? 'Building the Bambu Studio project…' : 'Building the 3MF…', true)
    const bits: string[] = []
    let blob: Blob
    if (template) {
      const project = await buildBambuProject(plates, {
        title: base,
        template,
        filaments,
        processOverrides: p.hasLayers
          ? { ...LITHO_PROCESS, layer_height: mm(litho!.layerHeight), initial_layer_print_height: mm(litho!.plateThickness) }
          : {},
      })
      blob = project.blob
      bits.push(...presetWarnings(template, filaments))
      if (project.oversize.length) bits.push(`Larger than the ${project.bed.width} mm bed: ${project.oversize.join(', ')}.`)
    } else {
      blob = await buildPlain3mf(plates, filaments, base)
    }

    const projectName = `${base}.3mf`
    for (const path of Object.keys(zip.files)) if (path.startsWith('stl/')) zip.remove(path)
    zip.file(projectName, blob, { compression: 'STORE' })
    const notes = zip.file('assembly.txt')
    if (notes) {
      const text = await notes.async('string')
      zip.file('assembly.txt', text.replace(/stl\/(backer|frame)\.stl/g, projectName))
    }
    const out = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
    const zipName = `${base}-${format}.zip`
    downloadBlob(out, zipName)

    const parts = plates.map((x) => x.name.toLowerCase()).join(', ')
    bits.unshift(
      template
        ? `Downloaded ${zipName} with ${projectName}: ${parts} on separate plates.`
        : `Downloaded ${zipName} with ${projectName}: ${parts}.`,
    )
    if (!litho) bits.push('Generate previews first to include the lithophane.')
    setStatus(bits.join(' '))
  } catch (e) {
    console.error(e)
    setStatus(`${label} export failed: ${e instanceof Error ? e.message : String(e)}`)
  } finally {
    btn.disabled = false
  }
}

/* ---------- download dialog ---------- */

/** The filaments a Bambu Studio project would be written with right now, without building it. */
function plannedFilaments(): Filament[] {
  const slots = lithoPreviewsReady() ? lithoSlots() : null
  const filaments = slots ? mapLithoLayers([], slots).filaments : []
  if (last?.frame || last?.backer) filaments.push(FRAME_FILAMENT)
  return filaments
}

function renderDownloadDialog(): void {
  const format = document.querySelector<HTMLInputElement>('input[name="downloadFormat"]:checked')?.value as DownloadFormat | undefined
  const bambu = $('downloadBambu')
  const go = $<HTMLButtonElement>('downloadGo')
  const note = $('downloadNote')
  note.textContent = lithoPreviewsReady() ? '' : 'Previews are not generated yet, so the lithophane is left out. Generate previews to include it.'
  note.hidden = note.textContent === ''
  bambu.hidden = format !== 'bambu'
  go.disabled = false
  if (format !== 'bambu') return

  const template = loadBambuTemplate()
  const info = $('downloadTemplate')
  const table = $('downloadFilaments')
  info.replaceChildren()
  table.replaceChildren()
  $('downloadPickTemplate').textContent = template ? 'Change template…' : 'Choose template…'
  $('downloadFilamentHint').hidden = true
  if (!template) {
    info.textContent = 'No template chosen yet. Pick a project saved from your Bambu Studio in Settings.'
    go.disabled = true
    return
  }
  const d = describeBambuTemplate(template)
  info.textContent = `${d.printer} · ${d.process}`
  const filaments = plannedFilaments()
  const matches = matchTemplateFilaments(template, filaments)
  filaments.forEach((f, i) => {
    const m = matches[i]!
    const row = document.createElement('div')
    row.className = 'download-filament' + (m.exact ? '' : ' warn')
    const num = document.createElement('span')
    num.className = 'download-filament-num'
    num.textContent = String(i + 1)
    const sw = document.createElement('span')
    sw.className = 'download-filament-swatch'
    sw.style.background = f.color
    const text = document.createElement('span')
    text.className = 'download-filament-text'
    const name = document.createElement('strong')
    name.textContent = f.name ?? f.color
    const preset = document.createElement('small')
    preset.textContent = m.exact ? m.preset : `Not in the template: uses ${m.preset}`
    text.append(name, preset)
    row.append(num, sw, text)
    table.append(row)
  })
  const missing = [...new Set(filaments.filter((_, i) => !matches[i]!.exact).map((f) => [f.brand?.split(' ')[0], f.line].filter(Boolean).join(' ')))]
  const hint = $('downloadFilamentHint')
  hint.hidden = missing.length === 0
  hint.textContent = `Add a ${missing.join(' and a ')} filament to your template so Bambu Studio recognises ${missing.length > 1 || filaments.filter((_, i) => !matches[i]!.exact).length > 1 ? 'these colours' : 'this colour'}.`
}

function openDownloadDialog(): void {
  const format = savedFormat()
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="downloadFormat"]')) r.checked = r.value === format
  renderDownloadDialog()
  $('downloadOverlay').style.display = 'flex'
  $('downloadGo').focus()
}

function closeDownloadDialog(): void {
  $('downloadOverlay').style.display = 'none'
}

function initDownloadDialog(): void {
  $('btnDownloadAll').addEventListener('click', openDownloadDialog)
  $('downloadCancel').addEventListener('click', closeDownloadDialog)
  const overlay = $('downloadOverlay')
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeDownloadDialog()
  })
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDownloadDialog()
  })
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="downloadFormat"]')) r.addEventListener('change', renderDownloadDialog)
  $('downloadPickTemplate').addEventListener('click', () => {
    closeDownloadDialog()
    ;(window as unknown as { openSettings?: () => void }).openSettings?.()
  })
  $('downloadGo').addEventListener('click', () => {
    const format = (document.querySelector<HTMLInputElement>('input[name="downloadFormat"]:checked')?.value ?? 'stl') as DownloadFormat
    try {
      localStorage.setItem(FORMAT_KEY, format)
    } catch {
      /* ignore */
    }
    closeDownloadDialog()
    void downloadAs(format)
  })
}

/** Millimetres as Bambu Studio writes them: no trailing zeros. */
const mm = (n: number): string => String(Number(n.toFixed(4)))

/* ---------- rendering ---------- */

function ensureViewer(): StackViewer {
  if (!viewer) {
    viewer = new StackViewer($('viewerHost'))
    for (const id of hiddenLayers) viewer.setHidden(id, true)
  }
  return viewer
}

let shownResult: AssemblyResult | null = null
let shownScore: ScoreResult | null = null
let lastFootprint = 0

function syncViewer(): void {
  if (view === 'editor' || view === 'laser' || !last) return
  const v = ensureViewer()
  const a = last.assembly
  const L = a.levels
  if (shownResult !== last) {
    shownResult = last
    v.setLayerMesh('frame', last.frame, { color: 0x4a3f47, roughness: 0.6, smooth: last.smooth })
    v.setLayerMesh('backer', last.backer, { color: 0x2b2629, roughness: 0.75 })
    v.setLayerPrism('glass', a.glass, [], L.glass?.[0] ?? 0, L.glass?.[1] ?? 0, {
      color: 0xbfe0ea,
      opacity: 0.28,
      roughness: 0.08,
    })
    v.setLayerPrism('litho', a.pack, [], L.litho[0], L.litho[1], { color: 0xf3efe6, roughness: 0.7 })
    v.setLayerPrism('panel', a.panel, [], L.panel?.[0] ?? 0, L.panel?.[1] ?? 0, {
      color: 0xd6eef2,
      opacity: 0.4,
      roughness: 0.1,
    })
    const ledZ0 = L.backer ? L.backer[1] : 0
    v.setLayerPrism(
      'led',
      a.channelRing,
      a.channelRing ? [a.pocket] : [],
      ledZ0,
      ledZ0 + Math.min(lb.stack.led.stripWidth, L.channelHeight),
      { color: 0xf2b24a, emissive: 0xf2a020, roughness: 0.4 },
    )
    const art = getLithoArtwork()
    if (art) {
      const b = loopBounds(a.sight)
      v.setArtwork(art.canvas, (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, art.widthMm, art.heightMm, L.litho[1] + 0.04)
    }
    const fp = loopSize(a.pack)
    const foot = fp.width + fp.height
    if (Math.abs(foot - lastFootprint) > lastFootprint * 0.2) {
      lastFootprint = foot
      v.refit()
    }
    shownScore = null
  }
  if (shownScore !== lastScore || !lastScore) {
    shownScore = lastScore
    v.setScore(lastScore?.segments ?? null, lastScore?.dots ?? null, (L.panel?.[0] ?? 0) - 0.02)
  }
  v.setView(view, layer)
  $('viewerEmpty').hidden = !!last.frame || view === 'solo'
  if (!last.frame) $('viewerEmpty').textContent = 'The frame could not be built with these settings. See the notes on the right.'
}

function syncLaser(): void {
  if (view !== 'laser') return
  $('laserLegend').hidden = layer === 'frame'
  $('routerLegend').hidden = layer !== 'frame'
  if (layer === 'frame') {
    const job = routerJob()
    const box = $('laserPreview')
    if (!job) {
      box.innerHTML = '<p class="stage-empty">Building the frame…</p>'
      return
    }
    box.innerHTML = routerToSvg(job, { preview: true })
    $('routerLegend').innerHTML =
      job.ops.map((op) => `<span><i class="lg" style="border-color:${op.stroke}"></i>${op.label}${op.through ? '' : `, ${fmt(op.depth, 2)} mm deep`}</span>`).join('') +
      `<span><b>Seen from the back.</b> Stock ${fmt(job.stock.width)} × ${fmt(job.stock.height)} × ${fmt(job.stock.thickness)} mm</span>`
    return
  }
  const d = layer === 'glass' ? glassDrawing() : panelDrawing()
  const host = $('laserPreview')
  if (!d) {
    host.innerHTML = `<p class="stage-empty">${layer === 'glass' ? 'Front glass' : 'Light panel'} is switched off.</p>`
    $('laserSize').textContent = ''
    return
  }
  host.innerHTML = drawingToSvg(d, { pad: 3, preview: true })
  const z = loopSize(d.cut[0]!)
  $('laserSize').textContent = `Cut size ${fmt(z.width)} × ${fmt(z.height)} mm`
  $('laserLegendScore').hidden = layer === 'glass'
}

function dl(el: HTMLElement, rows: [string, string][]): void {
  el.innerHTML = rows.map(([k, val]) => `<div><dt>${k}</dt><dd>${val}</dd></div>`).join('')
}

function sizeText(loop: PlanVertex[] | null | undefined): string {
  if (!loop) return 'off'
  const z = loopSize(loop)
  return `${fmt(z.width)} × ${fmt(z.height)} mm`
}

function layerSub(id: LayerId): string {
  const s = lb.stack
  const a = last?.assembly
  switch (id) {
    case 'frame':
      return a ? `${fmt(a.params.mouldingWidth)} × ${fmt(a.params.mouldingHeight)} mm section` : 'Printed moulding'
    case 'glass':
      return s.glass.on ? `${fmt(s.glass.thickness)} mm clear sheet` : 'Off'
    case 'litho':
      return a ? `${fmt(a.levels.litho[1] - a.levels.litho[0], 2)} mm print` : 'Photo and mask'
    case 'panel':
      return s.panel.on ? `${fmt(s.panel.thickness)} mm, ${fmt(lb.score.spacing, 1)} mm grid` : 'Off'
    case 'led':
      return s.panel.on ? (a ? `${Math.ceil(a.ledLength)} mm of strip` : `${fmt(s.led.stripWidth)} mm strip`) : 'Needs the light panel'
    case 'backer':
      return s.backer.on ? `${fmt(s.backer.thickness)} mm blocker` : 'Off'
  }
}

function layerOff(id: LayerId): boolean {
  const s = lb.stack
  return (id === 'glass' && !s.glass.on) || ((id === 'panel' || id === 'led') && !s.panel.on) || (id === 'backer' && !s.backer.on)
}

const EYE =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>'
const EYE_OFF =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.5 6.6C3.7 8.5 2 12 2 12s3.6 7 10 7c1.6 0 3-.4 4.3-1"/></svg>'

function renderNav(): void {
  const nav = $('layerNav')
  nav.innerHTML = LAYER_ORDER.map((id) => {
    const m = LAYERS[id]
    const off = layerOff(id)
    const hid = hiddenLayers.has(id)
    return `<div class="layer-row${id === layer ? ' sel' : ''}${off ? ' off' : ''}">
      <button type="button" class="layer-main" data-layer="${id}" aria-current="${id === layer}">
        <span class="swatch" style="background:${m.color}"></span>
        <span class="layer-text"><b>${m.name}</b><small>${layerSub(id)}</small></span>
        ${m.file ? `<span class="badge">${m.file}</span>` : ''}
      </button>
      <button type="button" class="eye${hid ? ' hid' : ''}" data-eye="${id}" aria-pressed="${!hid}" title="${hid ? 'Show' : 'Hide'} in 3D view" aria-label="${hid ? 'Show' : 'Hide'} ${m.name} in 3D view">${hid ? EYE_OFF : EYE}</button>
    </div>`
  }).join('')
}

function viewsFor(id: LayerId): [StageView, string][] {
  const base: [StageView, string][] = [
    ['assembled', 'Assembled'],
    ['exploded', 'Exploded'],
    ['solo', 'Only this layer'],
  ]
  // The three 3D views come first on every layer; the layer's own view is last.
  if (id === 'litho') return [...base, ['editor', 'Editor']]
  if (id === 'panel' || id === 'glass') return [...base, ['laser', 'Laser file']]
  if (id === 'frame') return [...base, ['laser', 'Router file']]
  return base
}

function renderTabs(): void {
  $('viewTabs').innerHTML = viewsFor(layer)
    .map(([v, label]) => `<button type="button" role="tab" data-view="${v}" aria-selected="${v === view}">${label}</button>`)
    .join('')
}

function renderReadouts(): void {
  const a = last?.assembly
  const s = lb.stack
  const levels = a?.levels ?? stackLevels(s, 3.5)
  if (a) {
    const p = a.params
    const outer =
      p.shape === 'imported'
        ? (() => {
            const z = loopSize(a.sight)
            return `${fmt(z.width + 2 * p.mouldingWidth)} × ${fmt(z.height + 2 * p.mouldingWidth)} mm`
          })()
        : isRadiusShape(p.shape)
          ? `radius ${fmt(p.sightWidth)} mm`
          : `${fmt(p.sightWidth)} × ${fmt(p.sightHeight)} mm`
    dl($('frameReadout'), [
      ['Outer size', outer],
      ['Moulding', `${fmt(p.mouldingWidth)} × ${fmt(p.mouldingHeight)} mm`],
      ['Rabbet', `${fmt(p.rabbetWidth, 2)} wide, ${fmt(p.rabbetDepth, 2)} deep`],
      ['Mesh', last?.frame ? `${last.frameTriangles.toLocaleString()} triangles${last.frameWatertight ? ', watertight' : ''}` : 'not built'],
    ])
    dl($('glassReadout'), [
      ['Cut size', sizeText(a.glass)],
      ['Gap to frame', `${fmt(s.tol.acrylicGap, 2)} mm per side`],
    ])
    dl($('panelReadout'), [
      ['Cut size', sizeText(a.panel)],
      ['Score lines', lastScore ? (lastScore.lineCount || lastScore.dots.length / 2).toLocaleString() : '-'],
      ['Score length', lastScore && lastScore.totalLength > 0 ? `${fmt(lastScore.totalLength / 1000, 2)} m` : '-'],
    ])
    dl($('ledReadout'), [
      ['Strip length', a.ledLength > 0 ? `${Math.ceil(a.ledLength)} mm` : 'off'],
      ['Channel', a.params.channel ? `${fmt(a.params.channel.width, 2)} wide, ${fmt(levels.channelHeight)} tall` : 'off'],
      ['Wire slot', a.backer?.slot ? `in the backer, ${s.led.wireSide}` : 'none'],
    ])
    dl($('backerReadout'), [
      ['Size', sizeText(a.backer?.outer)],
      ['Plinth', a.backer && a.backer.plinthHeight > 0 ? `${fmt(a.backer.plinthHeight)} mm, lifts the panel to the LEDs` : 'none'],
      ['Press fit', `${fmt(s.tol.backerGap, 2)} mm per side`],
    ])
  }
  const depth = levels.rabbetDepth
  const parts: string[] = [`Stack depth <b>${fmt(depth, 2)} mm</b>`]
  if (a) {
    parts.push(`Frame <b>${fmt(a.params.mouldingWidth)} × ${fmt(a.params.mouldingHeight)} mm</b> moulding`)
    if (a.ledLength > 0) parts.push(`LED strip <b>${Math.ceil(a.ledLength)} mm</b>`)
    parts.push(`Fit <b>${s.fit}</b>`)
  }
  $('stackReadout').innerHTML = parts.map((p) => `<span>${p}</span>`).join('')

  const rows: [string, string][] = []
  if (levels.glass) rows.push(['Glass', fmt(levels.glass[1] - levels.glass[0])])
  rows.push(['Lithophane', fmt(levels.litho[1] - levels.litho[0], 2)])
  if (levels.panel) rows.push(['Panel + LED zone', fmt(levels.channelHeight)])
  if (levels.backer) rows.push(['Backer', fmt(levels.backer[1] - levels.backer[0])])
  rows.push(['Slack', fmt(s.tol.depthSlack, 2)])
  rows.push(['Total', `${fmt(depth, 2)} mm`])
  dl($('stackSummary'), rows)

  const notes = last ? [...last.issues.map((t) => ['issue', t]), ...last.assembly.notes.map((t) => ['note', t])] : []
  const box = $('notes')
  box.hidden = notes.length === 0
  box.innerHTML = notes.map(([k, t]) => `<p class="${k}">${t}</p>`).join('')
}

function renderSketch(): void {
  const def = PROFILE_DEFS.find((p) => p.id === lb.frame.profile)
  $('profileHint').textContent = def?.description ?? ''
  const base = last?.assembly.params ?? { ...frameParams(), rabbetWidth: 4, rabbetDepth: 10 }
  try {
    const profile = buildProfile({ ...base, profile: lb.frame.profile, lipWidth: lb.frame.lipWidth, faceDepth: lb.frame.faceDepth })
    renderProfileSketch(document.getElementById('profileSketch') as unknown as SVGSVGElement, profile)
  } catch {
    /* sketch is decorative */
  }
}

function syncForm(): void {
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-k]')) {
    if (el === document.activeElement && el.type !== 'checkbox') continue
    const val = getPath(el.dataset.k!)
    if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = !!val
    else if (typeof val === 'number') el.value = String(Math.round(val * 1000) / 1000)
    else el.value = String(val)
  }
  const f = lb.frame
  const preset = f.shape !== 'imported'
  $('outerFields').hidden = !preset
  $('outerHField').hidden = isRadiusShape(f.shape)
  $('outerWLabel').textContent = isRadiusShape(f.shape) ? 'Radius (mm)' : 'Outer width (mm)'
  for (const el of document.querySelectorAll<HTMLInputElement>('[data-k="frame.outerW"],[data-k="frame.outerH"]')) el.disabled = f.autoOuter
  const dis = (sel: string, off: boolean): void => {
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(sel)) el.disabled = off
  }
  dis('[data-k="stack.glass.thickness"],[data-dl^="glass"]', !lb.stack.glass.on)
  dis('[data-k="stack.panel.thickness"],[data-k^="score."],[data-dl^="panel"]', !lb.stack.panel.on)
  dis('[data-k^="stack.led."]', !lb.stack.panel.on)
  dis('[data-k="stack.backer.thickness"],[data-dl="backer-stl"]', !lb.stack.backer.on)
}

function renderChrome(): void {
  const shell = $('shell')
  shell.dataset.layer = layer
  shell.dataset.view = view === 'editor' || view === 'laser' ? view : '3d'
  for (const p of document.querySelectorAll<HTMLElement>('.panel')) p.hidden = p.dataset.panel !== layer
  $('propsTitle').textContent = LAYERS[layer].name
  $('propsSub').textContent = layerSub(layer)
  $('propsSwatch').style.background = LAYERS[layer].color
  renderNav()
  renderTabs()
}

function showResult(): void {
  syncForm()
  renderChrome()
  renderReadouts()
  renderSketch()
  syncViewer()
  syncLaser()
  if (last) {
    setStatus(last.issues[0] ?? (last.assembly.notes[0] ?? 'Up to date'))
  }
}

function selectLayer(id: LayerId): void {
  layer = id
  const allowed = viewsFor(id).map(([v]) => v)
  if (id === 'litho') view = 'editor'
  else if (id === 'panel') view = 'laser'
  else if (id === 'frame' && view === 'laser') view = 'assembled'
  else if (!allowed.includes(view)) view = 'assembled'
  showResult()
  if (view === 'solo') viewer?.refit()
  if (id !== 'litho') scheduleBuild(0)
}

/* ---------- persistence ---------- */

function saveLocal(): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(lb))
  } catch {
    /* private mode */
  }
}

function loadLightbox(value: unknown): void {
  const next = defaults()
  mergeInto(next as unknown as Record<string, unknown>, value)
  lb = next
  lastKey = ''
  showResult()
  scheduleBuild(0)
}

/* ---------- wiring ---------- */

function onFieldChange(el: HTMLInputElement | HTMLSelectElement): void {
  const path = el.dataset.k!
  if (el instanceof HTMLInputElement && el.type === 'checkbox') {
    setPath(path, el.checked)
  } else if (typeof getPath(path) === 'number') {
    const n = (el as HTMLInputElement).valueAsNumber
    const min = Number((el as HTMLInputElement).min || '-Infinity')
    if (!Number.isFinite(n) || n < min) return
    setPath(path, n)
  } else {
    setPath(path, el.value)
  }
  if (path === 'stack.fit') lb.stack.tol = { ...FIT_PRESETS[lb.stack.fit as FitPreset], kerf: lb.stack.tol.kerf }
  syncForm()
  renderNav()
  $('propsSub').textContent = layerSub(layer)
  renderSketch()
  if (path.startsWith('router.')) {
    syncLaser()
    saveLocal()
    return
  }
  scheduleBuild(path.startsWith('score.') ? 150 : 350)
}

export function startApp(): void {
  initResetMenu((path) => {
    let o: unknown = defaults()
    for (const k of path.split('.')) o = (o as Record<string, unknown> | undefined)?.[k]
    return typeof o === 'number' || typeof o === 'string' ? String(o) : undefined
  })
  const profileSel = $<HTMLSelectElement>('profileSelect')
  profileSel.innerHTML = PROFILE_GROUPS.map(
    (g) =>
      `<optgroup label="${g.label}">${PROFILE_DEFS.filter((p) => p.group === g.id)
        .map((p) => `<option value="${p.id}">${p.label}</option>`)
        .join('')}</optgroup>`,
  ).join('')

  try {
    const saved = localStorage.getItem(STORE_KEY)
    if (saved) mergeInto(lb as unknown as Record<string, unknown>, JSON.parse(saved))
  } catch {
    /* ignore a bad saved value */
  }

  document.addEventListener('input', (e) => {
    const el = e.target
    if ((el instanceof HTMLInputElement || el instanceof HTMLSelectElement) && el.dataset.k) onFieldChange(el)
  })
  // Lithophane settings without their own handlers (thicknesses, layer count) still change the stack.
  document.querySelector('[data-panel="litho"]')?.addEventListener('change', () => scheduleBuild())

  $('layerNav').addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-layer],[data-eye]')
    if (!t) return
    if (t.dataset.eye) {
      const id = t.dataset.eye as LayerId
      if (hiddenLayers.has(id)) hiddenLayers.delete(id)
      else hiddenLayers.add(id)
      viewer?.setHidden(id, hiddenLayers.has(id))
      renderNav()
    } else selectLayer(t.dataset.layer as LayerId)
  })
  $('viewTabs').addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-view]')
    if (!t) return
    view = t.dataset.view as StageView
    showResult()
    viewer?.refit()
    if (view !== 'editor') scheduleBuild(0)
  })
  document.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-dl]')
    if (t) void downloadOne(t.dataset.dl!)
  })
  initDownloadDialog()
  initBambuTemplateUi()

  lithoBridge.onChange = () => {
    if (!readingLitho) scheduleBuild(600)
  }
  lithoBridge.extraExportFiles = extraFiles
  lithoBridge.getLightbox = () => structuredClone(lb)
  lithoBridge.setLightbox = (value) => {
    if (value !== undefined) loadLightbox(value)
  }

  showResult()
  scheduleBuild(200)
}
