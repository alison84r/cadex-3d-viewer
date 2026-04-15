import { useEffect, useState } from 'react'
import Viewer3D from './components/Viewer3D/Viewer3D'
import type { SidebarPanel } from './components/Sidebar/LeftSidebar'
import { useViewerStore } from './store/viewerStore'
import { fitToScene } from './lib/babylon/CameraManager'
import { deselectAll } from './lib/babylon/SelectionManager'

export default function App() {
  const [activePanels, setActivePanels] = useState<SidebarPanel[]>([])

  const setShadingMode    = useViewerStore((s) => s.setShadingMode)
  const toggleGrid        = useViewerStore((s) => s.toggleGrid)
  const setMeasureTool    = useViewerStore((s) => s.setMeasureTool)
  const setCameraMode     = useViewerStore((s) => s.setCameraMode)
  const cameraMode        = useViewerStore((s) => s.cameraMode)
  const cameraRef         = useViewerStore((s) => s.cameraRef)
  const babylonScene      = useViewerStore((s) => s.babylonScene)
  const clearSelection    = useViewerStore((s) => s.clearSelection)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return
      switch (e.key.toLowerCase()) {
        case 'w': setShadingMode('wireframe'); break
        case 'g': toggleGrid(); break
        case 'f': if (cameraRef && babylonScene) fitToScene(cameraRef, babylonScene.meshes.slice()); break
        case 'p': setCameraMode(cameraMode === 'perspective' ? 'orthographic' : 'perspective'); break
        case 'm': {
          const store = useViewerStore.getState()
          setMeasureTool(store.activeMeasureTool ? null : 'distance')
          break
        }
        case 'escape': {
          setMeasureTool(null)
          deselectAll()
          clearSelection()
          break
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cameraMode, cameraRef, babylonScene])

  const handlePanelToggle = (p: SidebarPanel) =>
    setActivePanels(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p])

  return <Viewer3D activePanels={activePanels} onPanelToggle={handlePanelToggle} />
}
