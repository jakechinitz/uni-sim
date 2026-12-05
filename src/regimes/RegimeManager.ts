// Owns the active scene AND the focus path (which galaxy → which star) so
// drill-down zoom is continuous: the galaxy you were looking at in COSMIC
// becomes the galaxy in GALAXY, that galaxy's star becomes the star in
// SYSTEM. Focus is committed at the moment of each regime transition by
// asking the outgoing regime to publish its child.

import * as THREE from 'three';
import type { RegimeContext, FocusState } from './Regime';
import { Regime } from './Regime';
import { CosmicRegime }    from './CosmicRegime';
import { GalaxyRegime }    from './GalaxyRegime';
import { SystemRegime }    from './SystemRegime';
import { AtomicRegime }    from './AtomicRegime';
import { SubstrateRegime } from './SubstrateRegime';
import { decodeZoom, RegimeKey } from '../core/Camera';
import { Composer } from '../render/Composer';
import { hashStr } from '../util/hash';

type Ctor = new (aspect: number, seed: number) => Regime;
const REGISTRY: Record<RegimeKey, Ctor> = {
  COSMIC:    CosmicRegime,
  GALAXY:    GalaxyRegime,
  SYSTEM:    SystemRegime,
  ATOMIC:    AtomicRegime,
  SUBSTRATE: SubstrateRegime,
};

function focusContextFor(key: RegimeKey, f: FocusState): string {
  switch (key) {
    case 'COSMIC':    return '';
    case 'GALAXY':    return f.galaxyId ?? '';
    case 'SYSTEM':    return `${f.galaxyId ?? ''}|${f.starId ?? ''}`;
    case 'ATOMIC':    return '';
    case 'SUBSTRATE': return '';
  }
}

function mixSeed(base: number, ctx: string): number {
  if (!ctx) return base;
  return (base ^ hashStr(ctx)) >>> 0;
}

// Soft cap on how many distinct (regime, focus) scenes we keep in GPU memory.
// Most users only ping-pong between the current galaxy and zoomed-out cosmic,
// so 6 is comfortable headroom without holding many BH disks + star clouds.
const CACHE_LIMIT = 8;

export class RegimeManager {
  current!: Regime;
  currentKey: RegimeKey = 'COSMIC';
  focus: FocusState = { galaxyId: null, starId: null };
  // App attaches this to swap OrbitControls onto the new camera whenever
  // the active regime changes.
  onRegimeChange?: (regime: Regime, key: RegimeKey) => void;
  private currentFocusCtx = '';
  // Pinned-focus map: { 'galaxyId' | 'starId' | 'planetId' → wall-time-pin }
  // pumpFocus() leaves a pinned field untouched. Pins are cleared on
  // explicit unpin (background click, regime change wipes child pins).
  private pinned = new Set<keyof FocusState>();
  // When false, the camera-ray focus fallback is disabled entirely: nothing
  // auto-selects; only explicit click-pins set focus. App mirrors the
  // "auto-focus" UI toggle here each frame.
  autoFocus = true;
  // LRU cache: cacheKey → {regime, lastUsed}. Recreating GalaxyRegime is
  // expensive (BH shaders, 6k star buffer, spiral mesh), so we cache rather
  // than dispose-and-rebuild on every zoom ping-pong.
  private cache = new Map<string, { regime: Regime; lastUsed: number }>();
  private accessCounter = 0;

  constructor(
    private renderer: THREE.WebGLRenderer,
    private composer: Composer,
    private seed: number
  ) {
    this.rebuild('COSMIC');
  }

  setSeed(seed: number) {
    this.seed = seed;
    this.focus = { galaxyId: null, starId: null };
    this.pinned.clear();
    // Seed change invalidates the whole cache (every regime would need
    // rebuilding against the new base seed anyway)
    for (const entry of this.cache.values()) entry.regime.dispose();
    this.cache.clear();
    this.current = null as unknown as Regime;
    this.rebuild(this.currentKey);
  }

  resetFocus() {
    this.focus = { galaxyId: null, starId: null };
    this.pinned.clear();
  }

  // Lock a single focus field to a chosen value. pumpFocus() will leave
  // pinned fields alone, so the user's selection survives camera moves.
  pinFocus(field: keyof FocusState, value: string | null) {
    this.focus[field] = value;
    if (value !== null) this.pinned.add(field);
    else this.pinned.delete(field);
    // Crossing focus committed → rebuild on next setZoom call.
  }

  unpinAll() {
    this.pinned.clear();
  }

  // Any focus field explicitly pinned by the user (vs. camera-ray fallback)?
  // App uses this to decide whether to fly the camera toward the focused
  // thing on zoom-in — free orbit is preserved when nothing's pinned.
  hasPin(): boolean { return this.pinned.size > 0; }

  // Called per frame. Commits focus from the outgoing regime when crossing
  // a regime boundary, then rebuilds against (regime, focus-mixed seed).
  setZoom(zoom: number) {
    const slice = decodeZoom(zoom);
    const switching = slice.regime !== this.currentKey;
    if (switching && this.autoFocus) {
      // Final publish from outgoing regime before we tear it down.
      // (Skipped when auto-focus is off — only explicit click-pins commit.)
      const pub = this.current.publishFocus();
      this.applyFocus(pub);
    }
    // Zooming out to the cosmic web keeps the galaxy you were in selected.
    // Otherwise the camera-ray fallback picks whichever galaxy the cosmic
    // camera happens to face, and zooming back in lands in a different galaxy:
    // everything done to the first one (a moved black hole, its evolved disk)
    // looks like it was reset. Clicking another galaxy, or empty space, lets go.
    if (switching && slice.regime === 'COSMIC' && this.focus.galaxyId) this.pinned.add('galaxyId');
    const fctx = focusContextFor(slice.regime, this.focus);
    if (switching || fctx !== this.currentFocusCtx) {
      this.rebuild(slice.regime);
      this.composer.flash(switching ? 0.55 : 0.30);
    }
  }

  // While inside a regime, allow the regime to update focus continuously
  // (e.g. CosmicRegime tracks which galaxy the camera ray is pointed at so
  // the focus is already correct when the user crosses into GALAXY).
  pumpFocus() {
    if (!this.autoFocus) return;   // auto-selection disabled
    const pub = this.current.publishFocus();
    this.applyFocus(pub);
  }

  private applyFocus(p: Partial<FocusState> | null) {
    if (!p) return;
    // Pinned fields are user-selected — never overwrite from the
    // camera-ray fallback published by regimes.
    if (p.galaxyId !== undefined && !this.pinned.has('galaxyId')) this.focus.galaxyId = p.galaxyId;
    if (p.starId   !== undefined && !this.pinned.has('starId'))   this.focus.starId   = p.starId;
  }

  resize(w: number, h: number) {
    if (this.current) this.current.resize(w, h);
  }

  update(ctx: RegimeContext, dt: number) {
    this.current.update({ ...ctx }, dt);
  }

  render(dt: number) {
    this.composer.setScene(this.current.scene, this.current.camera);
    this.composer.render(dt);
  }

  pick(intersect: THREE.Intersection) {
    return this.current.pick(intersect);
  }
  hoverInfo(intersect: THREE.Intersection) {
    return this.current.hoverInfo(intersect);
  }

  private rebuild(key: RegimeKey) {
    const fctx = focusContextFor(key, this.focus);
    const cacheKey = `${key}|${fctx}`;
    let entry = this.cache.get(cacheKey);
    if (entry) {
      // Hit — reuse the existing scene, just promote LRU
      entry.lastUsed = ++this.accessCounter;
      this.current = entry.regime;
    } else {
      // Miss — build, cache. Evict at the cap, but never the scenes whose
      // running state IS the user's universe: the single COSMIC root (its
      // N-body web) and the parent GALAXY of the current focus. Plain LRU
      // used to evict exactly those after visiting a few star systems, so
      // zooming back out rebuilt them from t=0 — "everything restarts".
      // Leaf scenes (SYSTEM/ATOMIC/SUBSTRATE) are cheap and go first.
      if (this.cache.size >= CACHE_LIMIT) {
        const parentGalaxy = `GALAXY|${this.focus.galaxyId ?? ''}`;
        const isProtected = (k: string) => k.startsWith('COSMIC|') || k === parentGalaxy;
        const isLeaf = (k: string) => !k.startsWith('COSMIC|') && !k.startsWith('GALAXY|');
        const passes: ((k: string) => boolean)[] = [
          k => isLeaf(k) && !isProtected(k),
          k => !isProtected(k),
          () => true,
        ];
        let victim: string | null = null;
        for (const ok of passes) {
          let oldestT = Infinity;
          for (const [k, e] of this.cache) {
            if (ok(k) && e.lastUsed < oldestT) { oldestT = e.lastUsed; victim = k; }
          }
          if (victim) break;
        }
        if (victim) {
          this.cache.get(victim)!.regime.dispose();
          this.cache.delete(victim);
        }
      }
      const Ctor = REGISTRY[key];
      const effSeed = mixSeed(this.seed, fctx);
      const w = this.renderer.domElement.clientWidth;
      const h = this.renderer.domElement.clientHeight;
      const regime = new Ctor(w / h, effSeed);
      regime.resize(w, h);
      this.cache.set(cacheKey, { regime, lastUsed: ++this.accessCounter });
      this.current = regime;
    }
    this.currentKey = key;
    this.currentFocusCtx = fctx;
    this.onRegimeChange?.(this.current, key);
  }
}
