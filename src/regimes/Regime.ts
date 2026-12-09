// Shared interface for every scale regime.
import * as THREE from 'three';
import type { QualitySettings } from '../core/Quality';
// Focus carries the user's drill-down path through the zoom hierarchy:
// "I'm looking at THIS galaxy in COSMIC", "this star in that galaxy", etc.
// Each regime can both READ focus (so e.g. SystemRegime builds the star
// the user picked) and WRITE focus (so e.g. CosmicRegime publishes "this
// is the galaxy nearest the camera" when zoom approaches GALAXY).
export interface FocusState {
  galaxyId: string | null;     // ID of the cosmic-web galaxy you're inside
  starId:   string | null;     // ID of the galactic star you're inside
}

export interface RegimeContext {
  seed: number;
  time: number;            // Gyr
  zoomIntra: number;       // 0..1 inside the regime
  edePulse: number;        // 0..1 strength of the Hubble-tension pulse
  entanglementOn: boolean;
  diskOn: boolean;         // galaxy starlight (density glow) toggle
  allStarsOn: boolean;     // galaxy: draw every particle bright, to follow the motion
  manyPastsOn: boolean;    // §22 ghost-trajectory overlay (visible when rewinding)
  dtWall: number;          // wall-clock seconds since last frame (UI animations)
  rate: number;            // current sim_sec / wall_sec from the speed slider
  quality: QualitySettings;
  focus: FocusState;
}

export interface DragTarget {
  id: string;
  object: THREE.Object3D;
  // (kept loose so any Object3D — Sprite, Mesh, Group — works)
  worldPos: THREE.Vector3;
  // Called by Drag with new world position. Regime updates state.
  /** `lift` is true while the drag is along dragPlaneNormal (see dragLift). */
  onDragMove: (p: THREE.Vector3, lift?: boolean) => void;
  // Called on release with linear velocity (world units / second).
  onDragEnd: (v: THREE.Vector3) => void;
  // Selectable but not movable: a press never grabs it, so dragging over it
  // orbits the camera as usual; a click still selects it.
  clickOnly?: boolean;
  /** Drag in this plane (through worldPos) instead of the screen plane, e.g. a galaxy's disk. */
  dragPlaneNormal?: THREE.Vector3;
  /** Holding Shift drags it along dragPlaneNormal (out of its plane) instead. */
  dragLift?: boolean;
}

export interface HoverInfo {
  title: string;
  rows: { k: string; v: string }[];
  note?: string;
}

export abstract class Regime {
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  draggable = new THREE.Group();   // raycast targets are children of this

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(55, aspect, 0.01, 1e6);
    this.scene.background = null;
    this.scene.add(this.draggable);
  }

  abstract update(ctx: RegimeContext, dt: number): void;
  abstract pick(intersection: THREE.Intersection): DragTarget | null;
  abstract bloomStrength(ctx: RegimeContext): number;
  // Optional: paper-physics hover panel for the intersected object.
  hoverInfo(_intersection: THREE.Intersection): HoverInfo | null { return null; }
  // Optional: a short note appended to the HUD's scale line (progress, caps).
  hudNote(): string { return ''; }
  // Regimes that publish a focus child (e.g. COSMIC picks the focused
  // galaxy nearest the camera ray) override this. Called per frame for
  // continuous tracking, and once more at the moment of regime transition
  // to commit the final selection. Default: no change.
  publishFocus(): Partial<FocusState> | null { return null; }
  // Black holes that should drive the gravitational-lensing post-process.
  // Each entry: world-space position + NDC-space lens radius (0.05 ≈
  // a few percent of the screen).
  lensSources(): { worldPos: THREE.Vector3; radius: number }[] { return []; }

  // World-space position of the currently focused object (if any).
  // Used by App to lerp the OrbitControls target toward the focused
  // thing as the user scrubs the zoom slider, so the camera flies
  // toward whatever the user clicked instead of pulling toward origin.
  // Default: no focus → null (target stays at origin).
  focusedWorldPos(_focus: FocusState): THREE.Vector3 | null { return null; }

  resize(w: number, h: number) {
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  dispose() {
    const disposeMat = (m: any) => {
      if (!m) return;
      // Plain texture-bearing fields (map, normalMap, alphaMap, ...) on
      // standard materials
      for (const k of ['map','alphaMap','normalMap','roughnessMap','metalnessMap','emissiveMap','envMap']) {
        const t = m[k];
        if (t && typeof t.dispose === 'function') t.dispose();
      }
      // Shader-material uniforms: walk them and dispose any THREE.Texture
      if (m.uniforms) {
        for (const u of Object.values(m.uniforms) as any[]) {
          const v = u?.value;
          if (v && typeof v.dispose === 'function' && v.isTexture) v.dispose();
        }
      }
      if (typeof m.dispose === 'function') m.dispose();
    };
    this.scene.traverse(o => {
      const m = (o as any).material;
      const g = (o as any).geometry;
      if (g && typeof g.dispose === 'function') g.dispose();
      if (Array.isArray(m)) m.forEach(disposeMat);
      else disposeMat(m);
    });
    // Clear scene children so any leftover refs aren't held by Three.js
    while (this.scene.children.length) this.scene.remove(this.scene.children[0]);
  }
}
