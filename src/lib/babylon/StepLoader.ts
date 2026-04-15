/**
 * STEP loader — heavy OC/WASM work runs in a Web Worker.
 * Main thread receives raw geometry + assembly tree, builds Babylon meshes.
 */
import type { Scene, AbstractMesh } from '@babylonjs/core'
import { Mesh, TransformNode, VertexData, PBRMaterial, Color3, Vector3, MeshBuilder } from '@babylonjs/core'
import type { StepPart, StepTreeNode, ExtractionStats, PMIAnnotation } from './StepWorker'
import type { TreeNode } from '../../types/viewer'
import { saveToCache, loadFromCache } from '../ModelCache'

export type StepProgressCallback = (msg: string) => void

export interface StepLoadResult {
  meshes: AbstractMesh[]
  tree:   TreeNode[]
  stats?: ExtractionStats
  pmi:    PMIAnnotation[]
}

// Muted, darker palette — used when the STEP file has no color data
const DEFAULT_COLORS = [
  '#3a7d5c', // dark green
  '#5a3e8a', // dark purple
  '#a0522d', // dark orange/sienna
  '#2a7a9a', // dark cyan
  '#8a6a2e', // dark tan/gold
  '#2e4f8a', // dark blue
  '#8a3a3a', // dark rose
  '#3a6b50', // dark sage
  '#2e6e6e', // dark teal
  '#6b6b1e', // dark yellow-green
]

// Singleton worker — created once, reused for every file load
let worker: Worker | null = null

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./StepWorker.ts', import.meta.url), { type: 'module' })
  }
  return worker
}

export async function loadSTEP(
  file: File,
  scene: Scene,
  onProgress: StepProgressCallback = () => {}
): Promise<StepLoadResult> {
  // ── Cache check ──────────────────────────────────────────────────────────────
  const cached = await loadFromCache(file.name, file.size)
  if (cached) {
    console.info(`[StepLoader] Cache hit: ${file.name}`)
    onProgress('Loading from cache…')
    const { meshes, colorMap } = buildMeshes(scene, cached.parts)
    const tree = convertTree(cached.tree, colorMap)
    return { meshes, tree, stats: cached.stats, pmi: cached.pmi ?? [] }
  }

  // ── Worker (OC WASM) ─────────────────────────────────────────────────────────
  onProgress(`Processing ${file.name}…`)
  const bytes = new Uint8Array(await file.arrayBuffer())

  const { parts, tree: stepTree, stats, pmi } = await new Promise<{ parts: StepPart[]; tree: StepTreeNode[]; stats: ExtractionStats; pmi: PMIAnnotation[] }>(
    (resolve, reject) => {
      const w = getWorker()
      w.onmessage = (e) => {
        if (e.data.ok) resolve({ parts: e.data.parts, tree: e.data.tree, stats: e.data.stats, pmi: e.data.pmi ?? [] })
        else reject(new Error(e.data.error))
      }
      w.onerror = (e) => reject(new Error(e.message))
      w.postMessage({ bytes }, [bytes.buffer])
    }
  )

  if (parts.length === 0) throw new Error('No geometry found in STEP file')

  // Save to cache in background — don't block the render
  saveToCache(file.name, file.size, parts, stepTree, stats, pmi)

  const { meshes, colorMap } = buildMeshes(scene, parts)
  const tree = convertTree(stepTree, colorMap)

  return { meshes, tree, stats, pmi }
}

// ── Babylon mesh builder ──────────────────────────────────────────────────────

export function buildMeshes(
  scene: Scene,
  parts: StepPart[],
): { meshes: AbstractMesh[]; colorMap: Map<number, string> } {
  const wrapper  = new TransformNode('STEPModelWrapper', scene)
  const meshes:   AbstractMesh[] = []
  const colorMap  = new Map<number, string>()   // partIndex → hex color

  parts.forEach((part, idx) => {
    if (part.positions.length === 0) return
    // Use XCAF label entry path as the mesh name (e.g. "0:1:1:3:2") so that
    // getMeshByName is always unambiguous — each instance has a distinct label
    // path even when multiple instances share the same display name/geometry.
    // Fall back to index-based name for non-XCAF strategies (instanceId = '').
    const meshId = part.instanceId || `step_part_${idx}`
    const mesh = new Mesh(meshId, scene)
    const vd   = new VertexData()
    vd.positions = part.positions
    vd.normals   = part.normals
    vd.indices   = part.indices
    // Per-face vertex colors — each vertex has RGBA from its BREP face's STEP color
    if (part.faceColors && part.faceColors.length === (part.positions.length / 3) * 4) {
      vd.colors = part.faceColors
    }
    vd.applyToMesh(mesh)

    const mat = new PBRMaterial(`stepMat_${idx}`, scene)
    // White albedo base — vertex colors provide actual per-face colors
    mat.albedoColor         = new Color3(1, 1, 1)
    mat.roughness           = 0.3
    mat.metallic            = 0.15
    mat.clearCoat.isEnabled = false
    mat.backFaceCulling     = false
    mesh.material = mat
    mesh.parent   = wrapper

    colorMap.set(idx, part.color ?? DEFAULT_COLORS[idx % DEFAULT_COLORS.length])
    meshes.push(mesh)

    // BREP topology edges — rendered as a LinesMesh sibling to the solid mesh
    if (part.edgePositions.length > 0) {
      const lines: Vector3[][] = []
      const ei = part.edgeIndices
      for (let i = 0; i < ei.length; i += 2) {
        const a = ei[i] * 3, b = ei[i + 1] * 3
        lines.push([
          new Vector3(part.edgePositions[a],     part.edgePositions[a + 1], part.edgePositions[a + 2]),
          new Vector3(part.edgePositions[b],     part.edgePositions[b + 1], part.edgePositions[b + 2]),
        ])
      }
      const edgeMesh = MeshBuilder.CreateLineSystem(`edges_${meshId}`, { lines }, scene)
      edgeMesh.color      = new Color3(0, 0, 0)
      edgeMesh.alpha      = 1.0
      edgeMesh.parent     = wrapper
      edgeMesh.isPickable = false
      // Store group starts for edge-length picking (segment-pair index → BREP edge)
      edgeMesh.metadata   = { edgeGroupStarts: part.edgeGroupStarts }
    }
  })

  if (meshes.length === 0) { wrapper.dispose(); return { meshes, colorMap } }

  // Auto-scale to fit viewport (~6 units)
  wrapper.computeWorldMatrix(true)
  const { min, max } = wrapper.getHierarchyBoundingVectors(true)
  const size   = max.subtract(min)
  const maxDim = Math.max(size.x, size.y, size.z)
  if (maxDim > 0) { const s = 6 / maxDim; wrapper.scaling = new Vector3(s, s, s) }

  // Center
  wrapper.computeWorldMatrix(true)
  const scaled = wrapper.getHierarchyBoundingVectors(true)
  const center = Vector3.Center(scaled.min, scaled.max)
  wrapper.position = new Vector3(-center.x, -center.y, -scaled.min.z)

  return { meshes, colorMap }
}

// ── StepTreeNode → TreeNode ───────────────────────────────────────────────────

let _nodeIdCounter = 0
function nextId() { return `step_${++_nodeIdCounter}` }

export function convertTree(
  nodes: StepTreeNode[],
  colorMap: Map<number, string>,
): TreeNode[] {
  return nodes.map(n => convertNode(n, colorMap))
}

function convertNode(n: StepTreeNode, colorMap: Map<number, string>): TreeNode {
  if (n.children.length > 0) {
    return {
      id:       nextId(),
      name:     n.name,
      meshName: null,
      color:    '',
      visible:  true,
      children: n.children.map(c => convertNode(c, colorMap)),
    }
  }
  // Leaf with geometry
  const color    = n.partIndex >= 0 ? (colorMap.get(n.partIndex) ?? '') : ''
  const meshName = n.partIndex >= 0
    ? (n.instanceId || `step_part_${n.partIndex}`)
    : null
  return {
    id:       nextId(),
    name:     n.name,
    meshName,
    color,
    visible:  true,
    children: [],
  }
}
