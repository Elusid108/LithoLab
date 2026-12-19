import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { PlanVertex } from '../geom/types.ts'
import { isDark, onThemeChange } from '../../theme.ts'

export type LayerId = 'frame' | 'glass' | 'litho' | 'panel' | 'led' | 'backer'

export const LAYER_ORDER: readonly LayerId[] = ['frame', 'glass', 'litho', 'panel', 'led', 'backer']

export type ViewMode = 'assembled' | 'exploded' | 'solo'

export interface LayerLook {
  color: number
  opacity?: number
  roughness?: number
  metalness?: number
  emissive?: number
  smooth?: boolean
}

/** How far each layer drops out of the back of the frame in the exploded view (in steps). */
const EXPLODE_STEP: Record<LayerId, number> = {
  frame: 0,
  glass: 1,
  litho: 2,
  panel: 3,
  led: 3.6,
  backer: 4.6,
}

function loopToShape(outer: PlanVertex[], holes: PlanVertex[][]): THREE.Shape {
  const shape = new THREE.Shape(outer.map((p) => new THREE.Vector2(p.x, p.y)))
  for (const h of holes) shape.holes.push(new THREE.Path(h.map((p) => new THREE.Vector2(p.x, p.y))))
  return shape
}

/** 3D preview of the whole light box: frame plus every layer in the rabbet. */
export class StackViewer {
  private readonly scene: THREE.Scene
  private readonly camera: THREE.PerspectiveCamera
  private readonly renderer: THREE.WebGLRenderer
  private readonly controls: OrbitControls
  private readonly root: THREE.Group
  private readonly groups = new Map<LayerId, THREE.Group>()
  private readonly offsets = new Map<LayerId, number>()
  private readonly hidden = new Set<LayerId>()
  private mode: ViewMode = 'assembled'
  private solo: LayerId = 'frame'
  private explodeGap = 14
  private artworkTexture: THREE.Texture | null = null
  private readonly resizeObserver: ResizeObserver
  private readonly host: HTMLElement
  private needsFit = true
  private raf = 0

  constructor(host: HTMLElement) {
    this.host = host
    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color(0xe4e0e2)

    const w = host.clientWidth || 800
    const h = host.clientHeight || 600
    this.camera = new THREE.PerspectiveCamera(38, w / h, 0.1, 6000)
    this.camera.up.set(0, 0, 1)
    this.camera.position.set(80, -180, 140)

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.setSize(w, h)
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping
    this.renderer.toneMappingExposure = 1.1
    host.appendChild(this.renderer.domElement)

    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    this.controls.maxPolarAngle = Math.PI * 0.95

    this.root = new THREE.Group()
    this.scene.add(this.root)
    for (const id of LAYER_ORDER) {
      const g = new THREE.Group()
      this.groups.set(id, g)
      this.offsets.set(id, 0)
      this.root.add(g)
    }
    this.addLights()
    this.addGround()
    this.applyTheme(isDark())
    onThemeChange((d) => this.applyTheme(d))

    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(host)
    this.loop()
  }

  /** Replace a layer with a triangle soup (9 floats per triangle). Null clears it. */
  setLayerMesh(id: LayerId, positions: Float32Array | null, look: LayerLook): void {
    this.clearLayer(id)
    if (!positions || positions.length < 9) return
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.computeVertexNormals()
    this.addSolid(id, geometry, look)
  }

  /** Replace a layer with a flat plate: outline (with holes) extruded from z0 to z1. */
  setLayerPrism(
    id: LayerId,
    outline: PlanVertex[] | null,
    holes: PlanVertex[][],
    z0: number,
    z1: number,
    look: LayerLook,
  ): void {
    this.clearLayer(id)
    if (!outline || outline.length < 3 || z1 - z0 <= 1e-6) return
    const geometry = new THREE.ExtrudeGeometry(loopToShape(outline, holes), {
      depth: z1 - z0,
      bevelEnabled: false,
      curveSegments: 1,
    })
    geometry.translate(0, 0, z0)
    this.addSolid(id, geometry, look)
  }

  /** Picture on the front face of the lithophane. */
  setArtwork(canvas: HTMLCanvasElement | null, cx: number, cy: number, width: number, height: number, z: number): void {
    if (this.artworkTexture) {
      this.artworkTexture.dispose()
      this.artworkTexture = null
    }
    if (!canvas || width <= 0 || height <= 0) return
    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    texture.anisotropy = 4
    this.artworkTexture = texture
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, alphaTest: 0.5, side: THREE.DoubleSide }),
    )
    mesh.position.set(cx, cy, z)
    mesh.renderOrder = 1
    this.groups.get('litho')!.add(mesh)
  }

  /** Score lines drawn on the light panel (x1, y1, x2, y2 per segment). */
  setScore(segments: Float32Array | null, dots: Float32Array | null, z: number): void {
    const g = this.groups.get('panel')!
    for (const child of [...g.children]) {
      if (child.userData.score) {
        g.remove(child)
        const o = child as THREE.LineSegments | THREE.Points
        o.geometry.dispose()
        ;(o.material as THREE.Material).dispose()
      }
    }
    if (segments && segments.length >= 4) {
      const pos = new Float32Array((segments.length / 4) * 6)
      for (let i = 0, j = 0; i < segments.length; i += 4) {
        pos[j++] = segments[i]!
        pos[j++] = segments[i + 1]!
        pos[j++] = z
        pos[j++] = segments[i + 2]!
        pos[j++] = segments[i + 3]!
        pos[j++] = z
      }
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
      const lines = new THREE.LineSegments(
        geo,
        new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.75 }),
      )
      lines.userData.score = true
      lines.renderOrder = 3
      g.add(lines)
    }
    if (dots && dots.length >= 2) {
      const pos = new Float32Array((dots.length / 2) * 3)
      for (let i = 0, j = 0; i < dots.length; i += 2) {
        pos[j++] = dots[i]!
        pos[j++] = dots[i + 1]!
        pos[j++] = z
      }
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
      const points = new THREE.Points(
        geo,
        new THREE.PointsMaterial({ color: 0xffffff, size: 0.7, transparent: true, opacity: 0.85 }),
      )
      points.userData.score = true
      points.renderOrder = 3
      g.add(points)
    }
  }

  setView(mode: ViewMode, solo: LayerId): void {
    this.mode = mode
    this.solo = solo
    this.applyVisibility()
  }

  setHidden(id: LayerId, hidden: boolean): void {
    if (hidden) this.hidden.add(id)
    else this.hidden.delete(id)
    this.applyVisibility()
  }

  /** Re-frame the camera on the next frame (e.g. after the size changed a lot). */
  refit(): void {
    this.needsFit = true
  }

  dispose(): void {
    cancelAnimationFrame(this.raf)
    this.resizeObserver.disconnect()
    for (const id of LAYER_ORDER) this.clearLayer(id)
    this.artworkTexture?.dispose()
    this.controls.dispose()
    this.renderer.dispose()
    this.renderer.domElement.remove()
  }

  private addSolid(id: LayerId, geometry: THREE.BufferGeometry, look: LayerLook): void {
    geometry.computeBoundingBox()
    const opacity = look.opacity ?? 1
    const material = new THREE.MeshStandardMaterial({
      color: look.color,
      roughness: look.roughness ?? 0.55,
      metalness: look.metalness ?? 0.02,
      flatShading: look.smooth !== true,
      transparent: opacity < 1,
      opacity,
      depthWrite: opacity >= 1,
      emissive: look.emissive ?? 0x000000,
      emissiveIntensity: look.emissive ? 0.55 : 0,
    })
    const mesh = new THREE.Mesh(geometry, material)
    mesh.castShadow = opacity >= 1
    mesh.receiveShadow = opacity >= 1
    mesh.renderOrder = opacity < 1 ? 2 : 0
    mesh.userData.solid = true
    this.groups.get(id)!.add(mesh)
    if (id === 'frame') {
      const box = geometry.boundingBox!
      const size = new THREE.Vector3()
      box.getSize(size)
      this.explodeGap = Math.max(10, Math.max(size.x, size.y) * 0.16)
    }
    this.applyVisibility()
  }

  private clearLayer(id: LayerId): void {
    const g = this.groups.get(id)!
    for (const child of [...g.children]) {
      if (id === 'panel' && child.userData.score) continue
      g.remove(child)
      const o = child as THREE.Mesh
      o.geometry?.dispose()
      const mat = o.material
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose())
      else mat?.dispose()
    }
  }

  private applyVisibility(): void {
    for (const id of LAYER_ORDER) {
      const g = this.groups.get(id)!
      g.visible = this.mode === 'solo' ? id === this.solo : !this.hidden.has(id)
    }
  }

  private targetOffset(id: LayerId): number {
    if (this.mode !== 'exploded') return 0
    return (EXPLODE_STEP.backer - EXPLODE_STEP[id]) * this.explodeGap
  }

  private fit(): boolean {
    const box = new THREE.Box3()
    let any = false
    for (const id of LAYER_ORDER) {
      const g = this.groups.get(id)!
      if (!g.visible || g.children.length === 0) continue
      const saved = g.position.z
      g.position.z = this.targetOffset(id)
      g.updateMatrixWorld(true)
      box.expandByObject(g)
      g.position.z = saved
      g.updateMatrixWorld(true)
      any = true
    }
    if (!any || box.isEmpty()) return false
    const size = new THREE.Vector3()
    const center = new THREE.Vector3()
    box.getSize(size)
    box.getCenter(center)
    const radius = Math.max(size.x, size.y, size.z, 1)
    this.controls.target.copy(center)
    const dist = radius * 1.7
    this.camera.position.set(center.x + dist * 0.42, center.y - dist * 0.95, center.z + dist * 0.85)
    this.camera.near = Math.max(0.05, radius / 200)
    this.camera.far = Math.max(6000, radius * 20)
    this.camera.updateProjectionMatrix()
    this.controls.update()
    return true
  }

  private addLights(): void {
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.55))
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xcfc8cc, 0.7))

    const key = new THREE.DirectionalLight(0xfff6ea, 1.5)
    key.position.set(120, -90, 220)
    key.castShadow = true
    key.shadow.mapSize.set(2048, 2048)
    key.shadow.camera.near = 10
    key.shadow.camera.far = 900
    const s = 320
    key.shadow.camera.left = -s
    key.shadow.camera.right = s
    key.shadow.camera.top = s
    key.shadow.camera.bottom = -s
    key.shadow.bias = -0.0005
    this.scene.add(key)

    const fill = new THREE.DirectionalLight(0xdfe6f2, 0.5)
    fill.position.set(-140, 80, 90)
    this.scene.add(fill)
  }

  private grid: THREE.GridHelper | null = null

  private applyTheme(dark: boolean): void {
    this.scene.background = new THREE.Color(dark ? 0x1b171e : 0xe4e0e2)
    const mats = this.grid?.material
    if (Array.isArray(mats)) {
      mats[0].color.set(dark ? 0x3a343e : 0xcdc6ca)
      mats[1].color.set(dark ? 0x2c2731 : 0xd8d2d5)
    }
  }

  private addGround(): void {
    const grid = new THREE.GridHelper(600, 30, 0xcdc6ca, 0xd8d2d5)
    this.grid = grid
    grid.rotation.x = Math.PI / 2
    grid.position.z = -0.05
    this.scene.add(grid)

    const ground = new THREE.Mesh(new THREE.PlaneGeometry(1200, 1200), new THREE.ShadowMaterial({ opacity: 0.16 }))
    ground.receiveShadow = true
    ground.position.z = -0.06
    this.scene.add(ground)
  }

  private resize(): void {
    const w = this.host.clientWidth
    const h = this.host.clientHeight
    if (w < 2 || h < 2) return
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this.renderer.setSize(w, h)
  }

  private loop = (): void => {
    this.raf = requestAnimationFrame(this.loop)
    if (this.host.clientWidth < 2) return
    for (const id of LAYER_ORDER) {
      const g = this.groups.get(id)!
      const target = this.targetOffset(id)
      const dz = target - g.position.z
      g.position.z = Math.abs(dz) < 0.02 ? target : g.position.z + dz * 0.18
    }
    if (this.needsFit && this.fit()) this.needsFit = false
    this.controls.update()
    this.renderer.render(this.scene, this.camera)
  }
}
