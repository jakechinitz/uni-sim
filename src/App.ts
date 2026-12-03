// Top-level orchestrator: renderer, composer, regime manager, time clock, UI, drag, save.

import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Composer } from './render/Composer';
import { RegimeManager } from './regimes/RegimeManager';
import { Clock } from './core/Clock';
import { z as cosmoZ, a as cosmoA, epoch as cosmoEpoch, edePulse } from './core/Cosmology';
import { decodeZoom } from './core/Camera';
import { bindUI, setHud, syncControls, updateAnchorPanel } from './ui/ui';
import { bindClosurePanel } from './ui/Closure';
import { bindTheoryPanel } from './ui/Theory';
import { updateHoverCard, pinHoverCard, unpinHoverCard } from './ui/HoverCard';
import { SaveData, autosave, emptySave, loadLocal } from './core/Store';
import { DragController } from './core/Drag';
import { formatRate, T_UNIV } from './util/units';
import type { RegimeKey } from './core/Camera';
import { AnchorManager } from './anchors/AnchorManager';
import { qualityForLevel } from './core/Quality';

// Camera-distance range per regime — wheel zooms within this range, then
// the slider crosses a band boundary and the next regime mounts with the
// camera starting at its maxDistance. So scrolling carries you seamlessly
// through cosmic → galaxy → system → substrate.
const REGIME_LIMITS: Record<RegimeKey, { min: number; max: number }> = {
  COSMIC:    { min: 9,   max: 96  },
  GALAXY:    { min: 5,   max: 80  },
  SYSTEM:    { min: 35,  max: 550 },
  ATOMIC:    { min: 6,   max: 22  },
  SUBSTRATE: { min: 6,   max: 45  },
};

// Minimum camera elevation (radians above the disk plane) on arrival in the
// regimes whose content is a thin disk.
const ARRIVAL_ELEVATION: Partial<Record<RegimeKey, number>> = {
  GALAXY: 0.62,   // ≈ 36°
  SYSTEM: 0.52,   // ≈ 30°
};

export class App {
  private renderer: THREE.WebGLRenderer;
  private composer: Composer;
  private regimes: RegimeManager;
  private clock = new Clock();
  private state: SaveData;
  private prevTime = 1; // ensure first frame with time≈0 fires the bang flash
  // Cinematic tour: when active, the zoom slider is flown slowly inward
  // (cosmic web → substrate) — a powers-of-ten descent. Purely drives the
  // existing zoom value; no physics is touched. 'T' or the ✦ tour button.
  private tourActive = false;
  private controls!: OrbitControls;
  private drag!: DragController;
  private canvas!: HTMLCanvasElement;
  // Anchor scenes (paper-derived dynamics demos). When `current` is set
  // we render the anchor scene instead of the regime view.
  private anchors!: AnchorManager;

  constructor() {
    const canvas = document.getElementById('c') as HTMLCanvasElement;
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: false, alpha: false,
      powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setClearColor(0x000000, 1);
    // HDR tone mapping. Without this, the bright PointLight in SystemRegime
    // clips planet surface colors to white near the star and pitch-black
    // far away. ACESFilmic compresses the high end so we can crank the
    // light intensity without losing detail.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    // Bumped from 1.05 — galaxies and the cosmic web were reading too
    // dark. 1.25 lifts the midtones into a legible range while ACES
    // still compresses the highlights cleanly.
    this.renderer.toneMappingExposure = 1.25;
    this.resize();

    // Pristine state, then overlay any save.
    const saved = loadLocal();
    this.state = saved ?? emptySave((Math.random() * 1e9) | 0);
    this.state.quality = qualityForLevel(this.state.quality).level;

    // Mirror state into clock.
    this.clock.scrub     = this.state.scrub;
    this.clock.speedExp  = this.state.speedExp;
    this.clock.direction = this.state.direction;
    this.clock.playing   = this.state.playing;
    this.clock.useLogPace = this.state.logPace ?? false;

    // Dummy scene/camera for composer init.
    const dummyScene = new THREE.Scene();
    const dummyCam = new THREE.PerspectiveCamera();
    this.composer = new Composer(this.renderer, dummyScene, dummyCam);

    this.regimes = new RegimeManager(this.renderer, this.composer, this.state.seed);
    this.anchors = new AnchorManager(window.innerWidth / window.innerHeight);
    this.applyQuality();

    // DragController is registered FIRST so its pointerdown handler runs
    // before OrbitControls' — when it grabs an object it stopImmediatePropagation
    // and OrbitControls never sees the event. Free-space drags fall through
    // to OrbitControls naturally.
    this.drag = new DragController(
      canvas,
      () => this.regimes.current.scene,
      () => this.regimes.current.camera,
      () => this.regimes.current.draggable,
      (i) => this.regimes.pick(i),
      (i) => this.regimes.hoverInfo(i)
    );
    this.drag.onHover = (info, x, y) => updateHoverCard(info, x, y);
    // Click a draggable → pin its hover card AND pin its focus so the
    // next zoom-in commits on the thing you clicked, not whatever the
    // camera ray happens to point at. Background click clears both.
    this.drag.onClickTarget = (info, target, x, y) => {
      // Black holes can't be drilled into, so pinning their hover card just
      // leaves them stuck "selected". Show on hover only (no pin) — like normal.
      if (!target.id.startsWith('bh-')) pinHoverCard(info, x, y);
      this.applyClickFocus(target.id);
    };
    // Dragging a black hole carries the galaxy, and with it any star the camera
    // is pinned to. Following that star would drag the camera along with the
    // galaxy, so a black-hole drag releases the star pin.
    this.drag.onDragStart = (target) => {
      if (target.id.startsWith('bh-')) { this.regimes.unpin('starId'); unpinHoverCard(); }
    };
    this.drag.onClickBackground = () => {
      unpinHoverCard();
      this.regimes.unpinAll();
    };
    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        unpinHoverCard();
        this.regimes.unpinAll();
        this.setTour(false);
        return;
      }
      // Don't steal keys while the user is typing in a form control.
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (ev.key === ' ') {
        ev.preventDefault();   // stop page scroll / button re-trigger
        (document.getElementById('btn-play') as HTMLButtonElement | null)?.click();
      } else if (ev.key === 't' || ev.key === 'T') {
        this.setTour(!this.tourActive);
      }
    });

    // ✦ tour — fly the zoom slowly from the cosmic web down to the substrate.
    const tourBtn = document.getElementById('btn-tour') as HTMLButtonElement | null;
    if (tourBtn) tourBtn.addEventListener('click', () => this.setTour(!this.tourActive));
    // Taking manual control of the zoom (wheel handled in onWheel) ends the tour.
    (document.getElementById('slider-zoom') as HTMLInputElement | null)
      ?.addEventListener('input', () => this.setTour(false));

    // Install OrbitControls on the initial regime and re-install on every
    // regime swap so the controls track whichever camera is active.
    this.installControls();
    this.regimes.onRegimeChange = () => this.installControls();

    this.regimes.setZoom(this.state.zoom);

    bindClosurePanel();
    bindTheoryPanel();

    bindUI({
      state: this.state,
      onChange: () => this.applyControlState(),
      // The time slider / Big Bang button are the ONLY controls meant to move
      // cosmic time. They go through onScrub so cosmetic toggles (entanglement,
      // disk, many-pasts, …) never re-assert scrub — re-asserting it snaps time
      // back from the future (scrub clamps to 1 past present), which jerked the
      // galaxy into a catch-up replay (vanishing SMBH, mass star deaths).
      onScrub: () => {
        this.clock.scrub = this.state.scrub;
        this.applyControlState();
      },
      onLoad: (data) => {
        data.quality = qualityForLevel(data.quality).level;
        this.state = data;
        this.applyQuality();
        this.clock.scrub      = data.scrub;
        this.clock.speedExp   = data.speedExp;
        this.clock.direction  = data.direction;
        this.clock.playing    = data.playing;
        this.clock.useLogPace = data.logPace ?? false;
        this.regimes.setSeed(data.seed);          // also resets focus
        this.regimes.setZoom(data.zoom);
        syncControls(this.state);
        autosave(this.state);
      },
      onNewSeed: () => {
        const newSeed = (Math.random() * 1e9) | 0;
        this.state.seed  = newSeed;
        this.state.scrub = 0;
        this.state.zoom  = 0.07;
        this.state.logPace = false;
        this.regimes.setSeed(newSeed);            // also resets focus
        this.regimes.setZoom(this.state.zoom);
        this.clock.scrub = 0;
        this.clock.useLogPace = false;
        syncControls(this.state);
        this.composer.flash(1.0);
        this.prevTime = 1; // ensure bang flash next frame
        autosave(this.state);
      },
      // Anchor (dynamics-demo) wiring. Selecting a scene from the
      // dropdown swaps the rendered scene for an isolated paper-derived
      // demo; the regime view stays alive in the background but isn't
      // drawn. Selecting "Live universe" returns to the regime flow.
      anchors: {
        list: this.anchors.list().map(e => ({
          id: e.meta.id,
          title: e.meta.title,
          tier: e.meta.tier
        })),
        onSelect: (id) => {
          if (id !== null) this.setTour(false);   // an anchor scene takes over the view
          this.anchors.setActive(id);
          if (id === null || !this.anchors.current) {
            updateAnchorPanel(null);
            // Returning to live: re-bind OrbitControls to the regime camera.
            this.installControls();
          } else {
            const m = this.anchors.current.meta;
            updateAnchorPanel({ title: m.title, paperRef: m.paperRef, blurb: m.blurb });
            // Anchor active: bind OrbitControls to the anchor's camera so
            // the user can orbit / zoom-with-wheel the demo.
            this.installControlsForAnchor(this.anchors.current.camera);
          }
        },
        onRestart: () => this.anchors.restart()
      }
    });

    window.addEventListener('resize', () => this.resize());
    // Wheel anywhere on the canvas → unified zoom slider. OrbitControls'
    // own wheel-zoom is disabled in installControls so they don't fight.
    canvas.addEventListener('wheel', this.onWheel, { passive: false });

    // Substrate info panel + packet emitter button
    const emitBtn = document.getElementById('btn-emit-packet');
    if (emitBtn) emitBtn.addEventListener('click', () => {
      const cur = this.regimes.current as unknown as { emitTelegrapherPacket?: () => void };
      cur.emitTelegrapherPacket?.();
    });

    this.loop();
  }

  private currentQuality() {
    return qualityForLevel(this.state.quality);
  }

  // Push UI control-state into the clock + regimes WITHOUT touching cosmic
  // time. `scrub` is deliberately excluded: it is lossy (clamps to 1 once
  // time runs past present), so only the dedicated onScrub path may write it.
  private applyControlState() {
    this.state.quality = qualityForLevel(this.state.quality).level;
    this.applyQuality();
    this.clock.speedExp   = this.state.speedExp;
    this.clock.direction  = this.state.direction;
    this.clock.playing    = this.state.playing;
    this.clock.useLogPace = this.state.logPace ?? false;
    this.regimes.setZoom(this.state.zoom);
    autosave(this.state);
  }

  private applyQuality() {
    const quality = this.currentQuality();
    this.state.quality = quality.level;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.pixelRatioCap));
    if (this.composer) this.composer.enableLens(quality.lensing);
    this.resize();
  }

  // Convert a clicked draggable's id into a focus pin on the right
  // field for the current regime. Galaxies pin the cosmic-web focus;
  // stars pin the galactic focus. BH clicks don't pin starId (BHs
  // aren't stars; the hover card pin is still useful but drill-in
  // needs a real star). Defects and unrecognised ids fall through.
  private applyClickFocus(id: string) {
    if (id.startsWith('gx-')) {
      this.regimes.pinFocus('galaxyId', id);
    } else if (id.startsWith('st-')) {
      this.regimes.pinFocus('starId', id);
    }
  }

  private resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    if (this.composer) this.composer.resize();
    if (this.regimes)  this.regimes.resize(w, h);
    if (this.anchors)  this.anchors.resize(w, h);
  }

  // OrbitControls per regime — handles left-drag orbit + right-drag pan.
  // Wheel zoom is OFF; instead the wheel adjusts the unified zoom slider
  // (see onWheel below) so scrolling carries you through regimes
  // continuously. Camera distance is derived from the slider each frame
  // in `applySliderDistance`.
  private installControls() {
    // Preserve view direction across regime swaps so the camera glides
    // into the next regime pointed at the same focused thing.
    const oldDir = this.controls
      ? this.controls.object.position.clone().sub(this.controls.target).normalize()
      : null;
    if (this.controls) this.controls.dispose();
    this.controls = new OrbitControls(this.regimes.current.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enableZoom = false;          // we own the wheel
    this.controls.enablePan = true;
    this.controls.screenSpacePanning = true;
    this.controls.rotateSpeed = 0.5;
    this.controls.panSpeed = 1.35;
    this.controls.target.set(0, 0, 0);
    if (oldDir) {
      const lim = REGIME_LIMITS[this.regimes.currentKey];
      const startDist = lim.max * 0.95;
      // Disk regimes live in the y = 0 plane. The cosmic camera looks along
      // that plane by default, so inheriting its direction verbatim lands
      // every galaxy and solar system exactly edge-on (a thin line). Keep the
      // approach azimuth, but arrive at least this far above the disk.
      const minElev = ARRIVAL_ELEVATION[this.regimes.currentKey];
      if (minElev !== undefined) {
        const az = Math.atan2(oldDir.x, oldDir.z);
        const elev = Math.max(minElev, Math.asin(Math.max(-1, Math.min(1, oldDir.y))));
        oldDir.set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev));
      }
      this.regimes.current.camera.position.copy(oldDir.multiplyScalar(startDist));
      this.regimes.current.camera.lookAt(this.controls.target);
    }
    this.controls.update();
    if (this.drag) this.drag.attachControls(this.controls);
  }

  // Attach OrbitControls to an anchor's camera so the user can orbit it.
  // Anchors get free rotation + pan; we leave wheel-zoom disabled so the
  // unified zoom slider's semantics aren't broken when the user returns
  // to live universe. Re-uses the same OrbitControls instance pattern as
  // installControls() for regime cameras.
  private installControlsForAnchor(cam: THREE.PerspectiveCamera) {
    if (this.controls) this.controls.dispose();
    this.controls = new OrbitControls(cam, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enableZoom = true;   // anchors don't use the unified zoom slider, so wheel-zoom is fine here
    this.controls.enablePan = true;
    this.controls.screenSpacePanning = true;
    this.controls.rotateSpeed = 0.5;
    this.controls.panSpeed = 0.8;
    this.controls.target.set(0, 0, 0);
    this.controls.update();
    if (this.drag) this.drag.attachControls(this.controls);
  }

  // Each frame: pin the camera at the radial distance the zoom slider
  // implies, preserving the orbit direction. Also lerp the controls
  // target toward the focused thing (the clicked galaxy/star) so the
  // camera flies INTO it as the user zooms — instead of pulling toward
  // world-origin while a perfectly-good focused target sits off-centre.
  private applySliderDistance() {
    const slice = decodeZoom(this.state.zoom);
    const lim = REGIME_LIMITS[slice.regime];

    // Lerp controls.target toward the focused thing ONLY when the user
    // has explicitly clicked-pinned something. Without a pin, the camera
    // free-orbits world origin like before. With a pin, the camera flies
    // smoothly into the clicked galaxy/star as the user scrolls in.
    // Only a pin made in this view counts: a galaxy clicked in the cosmic web
    // must not make the galaxy view chase whichever star the camera ray finds.
    // Nothing is followed while the user is holding an object, or the camera
    // would move under the pointer and fling the object away.
    const pinField = slice.regime === 'COSMIC' ? 'galaxyId' : 'starId';
    const focusPos = this.regimes.isPinned(pinField) && !this.drag?.busy
      ? this.regimes.current.focusedWorldPos(this.regimes.focus)
      : null;
    // Steer the orbit target toward a pinned focus ONLY. With no pin, leave
    // the target wherever the user right-click-panned it — don't yank it back
    // to world origin each frame (that fought the pan). Stronger lerp at higher
    // intra so the target snaps to the focused object near a regime boundary.
    if (focusPos) {
      const lerpRate = 0.04 + 0.16 * slice.intra;
      this.controls.target.lerp(focusPos, Math.min(1, lerpRate));
    }

    const dist = lim.max - (lim.max - lim.min) * slice.intra;
    const cam = this.regimes.current.camera;
    const dir = cam.position.clone().sub(this.controls.target);
    const curLen = dir.length();
    if (curLen < 1e-6) return;
    dir.multiplyScalar(dist / curLen);
    cam.position.copy(this.controls.target).add(dir);
  }

  // Wheel input is intercepted by the canvas listener (see constructor)
  // and routed into the unified zoom slider. deltaY < 0 (scroll up) = zoom
  // in. The slider's onChange handler in bindUI updates regime + camera
  // distance via the normal pipeline.
  private onWheel = (ev: WheelEvent) => {
    // In anchor mode the OrbitControls wheel-zoom is enabled; let the
    // wheel event pass through to OrbitControls untouched.
    if (this.anchors.current) return;
    ev.preventDefault();
    this.setTour(false);   // manual zoom takes over from the tour
    // Per-pixel wheel deltas vary by device. Tuned so a single mouse-wheel
    // notch (deltaY ≈ 100) moves the slider by ~0.02, meaning ~12 notches
    // to cross one regime band. Feels comparable to slider drag speed.
    const SENS = 0.00018;
    let z = this.state.zoom - ev.deltaY * SENS;
    z = Math.max(0, Math.min(0.9995, z));
    if (z === this.state.zoom) return;
    this.state.zoom = z;
    const sl = document.getElementById('slider-zoom') as HTMLInputElement;
    if (sl) sl.value = String(z);
  };

  // Start/stop the cinematic zoom tour. Starting near the deep end restarts
  // from the cosmic web so the flight always has somewhere to go.
  private setTour(on: boolean) {
    if (on && this.anchors.current) return;      // tours are for the live universe
    this.tourActive = on;
    const btn = document.getElementById('btn-tour');
    if (btn) btn.classList.toggle('on', on);
    if (on && this.state.zoom > 0.95) this.state.zoom = 0;
  }

  // Approximate physical width of the current view, for the HUD scale line.
  // COSMIC/GALAXY/SYSTEM are to relative scale; ATOMIC and SUBSTRATE are
  // schematic (the readout says so). Interpolates log-linearly within a band.
  private scaleReadout(regime: RegimeKey, intra: number, tGyr: number): string {
    const BANDS: Record<RegimeKey, [number, number, string]> = {
      COSMIC:    [25.5, 23.5, 'the cosmic web'],
      GALAXY:    [21.3, 20.0, 'a spiral galaxy'],
      SYSTEM:    [12.5, 11.3, 'a planetary system'],   // 1 AU = 29 scene units
      ATOMIC:    [-8.5, -10.0, 'atoms · schematic'],
      SUBSTRATE: [-34.5, -35.0, 'the substrate lattice · schematic'],
    };
    const [hi, lo, label] = BANDS[regime];
    let logM = hi + (lo - hi) * Math.min(1, Math.max(0, intra));
    // The cosmic web is drawn in comoving coordinates; the physical size of
    // the same patch is smaller by the scale factor a(t).
    const aNow = regime === 'COSMIC' ? cosmoA(tGyr) : 1;
    if (regime === 'COSMIC') logM += Math.log10(Math.max(aNow, 1e-12));
    const e = Math.round(logM);
    const SUP: Record<string, string> = { '-': '⁻', '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹' };
    const sup = String(e).split('').map(c => SUP[c] ?? c).join('');
    const frame = regime === 'COSMIC'
      ? ` · comoving view, a = ${aNow >= 0.01 ? aNow.toFixed(2) : aNow.toExponential(1)}` : '';
    return `view ≈ 10${sup} m · ${label}${frame}`;
  }

  // Show only the controls that do something at the current scale.
  // `null` = a scene preset is showing, where none of the scale-specific
  // controls apply.
  private lastCtxRegime: RegimeKey | null | undefined = undefined;
  private applyRegimeContext(regime: RegimeKey | null) {
    if (regime === this.lastCtxRegime) return;
    this.lastCtxRegime = regime;
    document.querySelectorAll<HTMLElement>('[data-regimes]').forEach(el => {
      el.classList.toggle('ctx-off', regime === null || !(el.dataset.regimes ?? '').split(' ').includes(regime));
    });
    document.getElementById('hud-disclaimer')?.classList.toggle('hidden', regime !== 'GALAXY');
  }

  private loop = () => {
    requestAnimationFrame(this.loop);
    const { dtWall, dtSim } = this.clock.tick();
    const quality = this.currentQuality();

    // sync state from clock
    this.state.scrub     = this.clock.scrub;
    this.state.direction = this.clock.direction;
    this.state.playing   = this.clock.playing;
    this.state.logPace   = this.clock.useLogPace;
    // Push the play head back into the slider every frame so the
    // user can SEE time advancing across the epoch ticks. Without
    // this, the only feedback playback gives is the HUD readout
    // updating — the slider thumb stays put and the time slider
    // looks dead.
    const sliderTimeEl = document.getElementById('slider-time') as HTMLInputElement | null;
    if (sliderTimeEl) sliderTimeEl.value = String(this.state.scrub);
    // Dim the time slider when paused so the user has a visible cue
    // that scrubbing now only ticks visuals (no physics advance).
    const timeLabel = document.querySelector('.time-slider') as HTMLLabelElement | null;
    if (timeLabel) timeLabel.classList.toggle('paused', !this.clock.playing);

    const tGyr = this.clock.time;
    // Big-bang flash whenever we arrive at t≈0 from elsewhere
    if (this.prevTime > 1e-3 && tGyr < 1e-6) this.composer.flash(1.0);
    // Recombination beat (~380 kyr) — universe transparent. Fires when
    // crossing t = 3.8e-4 Gyr in the forward direction.
    const T_RECOMB = 3.8e-4;
    if (this.prevTime < T_RECOMB && tGyr >= T_RECOMB && this.clock.direction > 0) {
      this.composer.flash(0.45);
    }
    this.prevTime = tGyr;

    // Cinematic tour: fly the zoom inward at a slow, constant pace
    // (~80 s for the full cosmic-web → substrate descent).
    if (this.tourActive) {
      this.state.zoom = Math.min(1, this.state.zoom + dtWall / 80);
      const zl = document.getElementById('slider-zoom') as HTMLInputElement | null;
      if (zl) zl.value = String(this.state.zoom);
      if (this.state.zoom >= 1) this.setTour(false);
    }

    const ede  = edePulse(tGyr);
    const slice = decodeZoom(this.state.zoom);
    this.state.regime = slice.regime;

    // The galaxy's disk integrator clamps Myr/s and Gyr/s to the same
    // stability-capped rate, but only the GALAXY regime runs it — at cosmic
    // scale Gyr/s is genuinely faster. So hide the Gyr/s chip (and fold the
    // rate down) only while actually looking at a galaxy.
    const sgGalaxy = slice.regime === 'GALAXY' && !this.anchors.current;
    const gyrChip = document.querySelector<HTMLButtonElement>('#speed-presets .chip[data-exp="16.5"]');
    if (gyrChip) {
      const want = sgGalaxy ? 'none' : '';
      if (gyrChip.style.display !== want) gyrChip.style.display = want;
    }
    if (sgGalaxy && this.state.speedExp > 14) {
      this.state.speedExp = 13.5;
      this.clock.speedExp = 13.5;
      const sp = document.getElementById('slider-speed') as HTMLInputElement | null;
      if (sp) sp.value = '13.5';
      document.querySelectorAll<HTMLButtonElement>('#speed-presets .chip').forEach(ch =>
        ch.classList.toggle('on', Math.abs(parseFloat(ch.dataset.exp ?? '') - 13.5) < 0.05));
    }

    // If an anchor scene is active, take the alternate render path —
    // we skip the regime flow entirely and just step + render the anchor.
    const anchor = this.anchors.current;
    if (anchor) {
      anchor.update({ playing: this.clock.playing, wallDt: dtWall, simDt: dtSim, quality });
      // Keep OrbitControls' damping/rotation alive each frame.
      if (this.controls) this.controls.update();
      // Anchors that include BHs publish lens sources just like regimes.
      const lensSources = quality.lensing ? anchor.lensSources().slice(0, quality.maxLensSources) : [];
      this.composer.setLensSources(anchor.camera, lensSources);
      this.composer.setScene(anchor.scene, anchor.camera);
      this.composer.render(dtWall);
    } else {
      // Live-universe path.

      // Continuously refresh focus from the current regime (so the next
      // regime transition has the right child), then apply zoom — which
      // commits focus + rebuilds if (regime, focus) changed.
      this.regimes.autoFocus = this.state.toggles.autoFocus ?? true;
      this.regimes.pumpFocus();
      this.regimes.setZoom(this.state.zoom);

      const tUpd = performance.now();
      this.regimes.update({
        seed: this.state.seed,
        time: tGyr,
        zoomIntra: slice.intra,
        edePulse: ede,
        entanglementOn: this.state.toggles.entangle,
        diskOn: this.state.toggles.disk ?? true,
        manyPastsOn: (this.state.toggles.manyPasts ?? false) && this.clock.direction === -1 && this.clock.playing,
        dtWall,
        rate: this.clock.speed,
        quality,
        focus: this.regimes.focus
      }, dtSim);
      // Rolling CPU cost of the physics/update step, for profiling (ms).
      this.updateMs += 0.05 * (performance.now() - tUpd - this.updateMs);
      (window as unknown as { __unisimUpdateMs?: number }).__unisimUpdateMs = this.updateMs;

      if (this.controls) {
        this.controls.update();
        this.applySliderDistance();
      }
      // Feed BH lens sources into the post-process for the current camera.
      const lensSources = quality.lensing ? this.regimes.current.lensSources().slice(0, quality.maxLensSources) : [];
      this.composer.setLensSources(this.regimes.current.camera, lensSources);
      this.regimes.render(dtWall);
    }

    // HUD
    const zR = cosmoZ(tGyr);
    const ep = cosmoEpoch(tGyr);
    const tLabel = tGyr < 1e-3   ? `t = ${(tGyr * 1e6).toFixed(2)} kyr`
                  : tGyr < 1     ? `t = ${(tGyr * 1000).toFixed(0)} Myr`
                  : tGyr <= T_UNIV + 0.005 ? `t = ${tGyr.toFixed(2)} Gyr`
                  : tGyr < 100   ? `t = ${tGyr.toFixed(2)} Gyr · future`
                                 : `t = ${tGyr.toExponential(2)} Gyr · far future`;
    const zLabel = isFinite(zR) ? (zR > 1000 ? `z ≈ ${zR.toExponential(2)}` : `z ≈ ${zR.toFixed(2)}`) : 'z ≈ ∞';
    setHud({
      time:  `${tLabel} · ${zLabel} · ${ep.label}`,
      zoom:  anchor ? 'scene preset' : `${slice.regime} ▸ ${slice.intra.toFixed(2)}`,
      speed: this.clock.useLogPace
        ? `log-pace · ${this.clock.logPaceWallSec}s sweep`
        : formatRate(this.clock.speed),
      epoch: ep.label,
      scale: anchor
        ? `scene preset · ${anchor.meta.title} · paper ${anchor.meta.paperRef} · isolated demo, not to scale`
        : this.scaleReadout(slice.regime, slice.intra, tGyr) + this.regimes.current.hudNote()
    });

    this.applyRegimeContext(anchor ? null : slice.regime);

    // Substrate info panel — visible only at SUBSTRATE scale
    const spPanel = document.getElementById('substrate-panel');
    if (spPanel) {
      const atSub = slice.regime === 'SUBSTRATE';
      spPanel.classList.toggle('hidden', !atSub);
      if (atSub) {
        const cur = this.regimes.current as unknown as {
          totalCellCount?: () => number; saturatedCellCount?: () => number;
        };
        const total = cur.totalCellCount?.() ?? 0;
        const sat   = cur.saturatedCellCount?.() ?? 0;
        const c = document.getElementById('sp-cells');
        const s = document.getElementById('sp-saturated');
        if (c) c.textContent = total.toLocaleString();
        if (s) s.textContent = `${sat} / ${total.toLocaleString()}`;
      }
    }

    // Autosave only every ~1.5 sec wall time, not every frame. The
    // throttle inside autosave() collapsed bursts but still fired the
    // tiny setTimeout dance 60×/sec — cumulative GC noise.
    this._autosaveAccum += dtWall;
    if (this._autosaveAccum >= 1.5) {
      this._autosaveAccum = 0;
      autosave(this.state);
    }
  };
  private _autosaveAccum = 0;
  private updateMs = 0;
}
