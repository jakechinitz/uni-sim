// GALAXY: a self-gravitating stellar disk + central BH. 24,000 stars feel each
// other through a particle-mesh solve plus the paper's response law, applied
// by its disk rule (§15); bars and arms that appear are emergent. BHs are
// draggable; stars are click-to-focus.

import * as THREE from 'three';
import { Regime, RegimeContext, DragTarget, HoverInfo, FocusState } from './Regime';
import { mulberry32 } from '../core/Rng';
import { hashStr } from '../util/hash';
import { radialGlow, deltaSField } from '../render/Glow';
import { visualRatePerWall } from '../util/timeScale';
import { BlackHole } from '../render/BlackHole';
import { Body, nuRAR } from '../core/Gravity';
import { TelegrapherField } from '../render/Telegrapher';
import { ManyPasts } from '../render/ManyPasts';
import { hawkingSolar, scrambling, formatSI } from '../core/Closure';
import { M_SUN, T_UNIV } from '../util/units';
import { FFT2D } from '../util/fft';
import { a as scaleFactor, hubbleRatio, checkpoints } from '../core/Cosmology';
import { imfSample, mainSeqLifetime, SUPERNOVA_MASS, msLuminosity, msRadius, effTemp, blackbodyRGB, sfhSample, sfhRate, sfhUnformed, buildPopulationLight } from '../core/StellarLifecycle';

// Stars in the disk. Gravity is an FFT particle-mesh solve, so cost is linear
// in this count. Each point still stands for ~10⁷ real solar systems (the
// Milky Way has ~3×10¹¹ stars).
const N_STARS = 24000;
// ---- Self-gravitating disk ----
// Verified in /tmp prototypes: a warm Q-stable exponential disk under
// particle-mesh gravity + the paper's RAR forms a stable, confined MOND bar
// (A2 → ~0.3 with ~98% of stars retained). Knobs trade structure↔stability.
const SG_GN = 48;             // PM grid resolution (NxN)
const SG_PAD = 128;           // zero-padded FFT size for the isolated convolution (≥ 2·SG_GN − 1)
const GLOW_N = 128;           // resolution of the starlight texture
const GLOW_W = 32;            // coarse grid for light that has spread out (dispersed young stars)
const GLOW_H = 48;            // segments of the starlight sheet (its height follows the stars)
const SG_DISK_MASS = 1500;    // disk self-gravity mass (sim units)
const SG_BH_MASS = 80;        // light central mass (bar-favoring; SG-only)
const SG_RD = 5.0;            // exponential disk scale length
const SG_EPS_CELLS = 0.3;     // softening, in grid cells
const SG_DT_MAX = 0.12;       // max integration step (Verlet stability)
const SG_Z0 = 0.25;           // vertical scale height of the stellar sheet (sech² profile)
const SG_BH_SOFT2 = 9.0;      // central-mass softening² (spreads the core, no spike)
const SG_Q = 0.9;             // baked Toomre-Q (best from tuning: strong bar, low drift)
const R_GAL   = 18;
const G_SIM   = 0.0008;
// a0 placed where the paper puts it for a disk galaxy: the Newtonian
// acceleration at the disk edge is a few tenths of a0 (Milky-Way-like:
// g_bar(R_opt) ≈ 0.3–0.4 a0), so the rotation curve flattens INSIDE the disk
// (the RAR's signature) and beyond the edge the deep-MOND tail binds stars.
// With the old 1e-4 the whole disk was Newtonian (g_bar(R_GAL) ≈ 37 a0):
// arm-tip stars flung by the bar coasted away on 1/r² and never returned
// (prototype r_max 29 → 133 over 3000 steps). At 0.012 (ν ≈ 2.3 at the
// edge) ejecta stay bounded at ~2 R_GAL and come back (r_max 29–41).
const A0_SIM  = 0.012;

// Camera response: how a star's luminosity L (in L☉) becomes brightness and
// glow size on screen. Real stars span about ten million in luminosity; this
// compresses that the way a long exposure does. Display choices, not physics.
const STAR_GAIN = 0.56, STAR_B_EXP = 0.30, STAR_B_FAINT = 0.12, STAR_B_MIN = 0.26, STAR_B_MAX = 3.6;   // brightness = GAIN · L^EXP (gentler exponent below 1 L☉)
const STAR_SIZE = 0.125, STAR_S_EXP = 0.15, STAR_S_MIN = 0.09, STAR_S_MAX = 0.34;   // glow diameter, world units
const STAR_SPIKE_FROM = 1.3, STAR_SPIKE_SPAN = 1.2;
const CLUSTER_GAIN = 0.30, CLUSTER_SIZE = 0.14;
const STAR_CROWD = 0.35, STAR_CROWD_REF = 20;         // points dim by 1/(1 + CROWD·Σ/REF) in dense regions (Σ in mass per mesh cell; a calm centre is about 15 to 20)        // young clusters: brightness = GAIN · √(their light / the parcel's old light)   // diffraction spikes fade in above this brightness
// Late evolution. A red giant is taken at GIANT_GAIN times its main-sequence
// luminosity with a ~4300 K surface; a white dwarf at ~11000 K. Round values.
const GIANT_GAIN = 40;
const GIANT_RGB = blackbodyRGB(4300);
const WD_RGB = blackbodyRGB(11000);

// Star formation across the disk. Each particle is a parcel of about two
// million suns. Episodes of star formation fire in parcels at a rate per area
// ∝ Σ^1.4 (the observed Kennicutt–Schmidt law), and only where the gas is
// dense enough to collapse under its own gravity: Σ_gas > α κ c_s / (3.36 G),
// the Toomre criterion with the observed threshold (Martin & Kennicutt 2001).
// The gas is taken as the not-yet-formed share of each parcel. An episode
// turns SF_BURST of a parcel's mass into stars; the total rate follows the
// star-formation history. Standard observational inputs, not from the paper.
const SF_KS = 1.4;
const SF_ALPHA = 0.69;
const SF_SOUND_KMS = 6;
const SF_BURST = 0.01;
const EPISODE_GYR = 3;         // star formation in the last EPISODE_GYR is followed episode by episode
const HAZE_SIZE = 1.8;         // width of an off-sheet parcel's blob of light, world units
const HAZE_FROM = 0.6, HAZE_FULL = 1.6;   // heights above the local mid-plane between which a parcel's light leaves the sheet
const HAZE_THICK_FROM = 0.40, HAZE_THICK_FULL = 0.85;   // local thickness of the disk over which all its light leaves the sheet (a calm disk is about 0.23)
const HAZE_GAIN = 0.014;      // brightness of one blob, set to match the sheet at moderate density
const CLUSTER_RISE_MYR = 3;    // a new cluster is hidden in its birth cloud at first and emerges over about this long
const CLUSTER_MYR = 300;      // a new cluster stays compact for about this long, then has dispersed
// Physical scale of the disk, used only to turn simulation time into years
// for the ages of those episodes: a Milky-Way-like size and rotation speed.
const DISK_RADIUS_KPC = 15, DISK_SPEED_KMS = 220;

// Retained stock (paper App. O.3), carried as live particles.
const SG_STOCK_N = 12000;            // stock particles
const SG_STOCK_RT = 2.5 * R_GAL;     // the stock is followed out to this radius
const SG_STOCK_RMAX = 4 * R_GAL;     // extent of the enclosed-mass tables
const SG_STOCK_BINS = 256;           // radial bins of those tables
const SG_STOCK_SOFT2 = 0.1;          // softening² of a monopole pull, about one bin width²
const SG_CONTACT_K = 1;              // contact proposals per stock particle per orbital period (the paper's Milky-Way runs use 1)
const SG_CONTACT_WORK = 0.45;        // work register per unit stock mass, in V_f² (the paper's galaxy-scaled allowance)

interface BHView {
  mesh: BlackHole;
  body: Body;
  mass: number;          // sim units (sets RAR g_bar around it)
  realMassSolar: number; // physical mass for hover (T_H, S_BH)
  isCentral: boolean;
  diskTiltAxis: THREE.Vector3;
  diskTiltAngle: number;
  entHalo: THREE.Sprite; // per-BH entanglement halo — parented to mesh
                         // so dragging the BH moves its halo with it.
}

// Build a δS-field halo sprite for a BH. The texture's alpha profile
// is the paper's static-limit capacity drain δS ∝ r_s/r (paper §11),
// clamped to 1 inside the horizon and quadratic-faded at the sprite
// edge. When multiple bodies' halos overlap, additive blending sums
// them — exactly how the static linearised equation ∇²δS = −(κ/γ)ρ
// superposes contributions. Opacity is driven each frame by
// ctx.entanglementOn × pulse so each BH announces its drained
// capacity. Non-pickable so clicks fall through to the BH mesh itself.
function makeBHHalo(scaleHint: number): THREE.Sprite {
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: deltaSField(256, 0.06, '#7ad7ff'),
    color: 0x7ad7ff,
    blending: THREE.AdditiveBlending,
    depthWrite: false, transparent: true,
    opacity: 0
  }));
  halo.scale.setScalar(scaleHint);
  halo.raycast = () => {};
  return halo;
}

interface Star {
  body: Body;
  baseColor: THREE.Color;   // blackbody colour at its main-sequence temperature (linear RGB)
  lum: number;              // main-sequence luminosity, L☉
  temp: number;             // main-sequence effective temperature, K
  lookB: number;            // on-screen brightness on the main sequence (camera response)
  lookS: number;            // on-screen glow size on the main sequence, world units
  mass: number;        // M☉ — drives lifetime + death channel
  birth: number;       // cosmic time (Gyr) when this star ignites
  lifetime: number;    // Gyr — main-sequence span, t ∝ M^−2.5
  state: 'main' | 'giant' | 'dead' | 'absorbed';
  deathT: number;      // cosmic Gyr when it died/was eaten (Infinity if alive)
  spawnedBH: boolean;  // true once we've added a stellar BH from a supernova
  yOff: number;        // initial vertical offset (heights are dynamic once the disk is seeded)
}


export class GalaxyRegime extends Regime {
  private stars: Star[] = [];
  private starGeom: THREE.BufferGeometry;
  private starMaterial: THREE.ShaderMaterial;
  private szAttr!: THREE.BufferAttribute;
  // Population light (see StellarLifecycle.buildPopulationLight) and the
  // star-formation episodes that feed it.
  private pop = buildPopulationLight(GIANT_GAIN, GIANT_RGB);
  private epAge = new Float32Array(N_STARS).fill(1e9);    // Myr since the parcel's last star-formation episode
  private sgSigStar = new Float32Array(N_STARS);          // surface density under each star (mass per mesh cell)
  private sgSigMax = 0;
  private sgOff = new Float32Array(N_STARS);              // each star's height above its local mid-plane
  private hzAttr!: THREE.BufferAttribute;                 // share of each parcel's light drawn off the sheet (0..1)
  private haze!: THREE.Points;
  private hazeMat!: THREE.ShaderMaterial;
  private myrPerUnit = 1.4;                               // Myr per simulation time unit (set at seeding)
  private sfCarry = 0;
  private a0Seed = A0_SIM;                                // a₀ at the epoch the disk was last seeded
  private scrubUntil = 0;                                 // wall time at which a time-slider drag counts as finished
  private cosmicDtMyr = 0;                                // cosmic time advanced this frame, Myr
  private vFlat = 0.35;                                   // flat rotation speed, sim units (set at seeding)
  private vcTab: Float32Array = new Float32Array(1).fill(0.35);   // rotation curve v_c(R), set at seeding
  private tNow = 13.7;                                    // cosmic time of the current frame, Gyr
  private oldLight = new Float32Array(3);                 // a parcel's light from its older stars (RGB, per unit mass), cached
  private oldLightT = -1e9;
  private points: THREE.Points;
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private bhs: BHView[] = [];
  private haloMesh: THREE.Sprite;
  private fieldLines: THREE.LineSegments;
  private flMaterial: THREE.LineBasicMaterial;
  private entGroup!: THREE.Group;
  private picked: THREE.Sprite;
  private focusReticle!: THREE.Sprite;
  private time = 0;
  private wallTime = 0;
  // Magnetic cursor support: pick() updates these when a star is under
  // the pointer; update() lerps the picked sprite onto that star and
  // fades it once the hover stops being refreshed.
  private hoveredStarIdx = -1;
  private hoveredAtWall  = -10;
  // Catch-up suppression: a freshly mounted galaxy at cosmic t ≈ 13 Gyr —
  // or a cached galaxy revisited after cosmic time has jumped forward —
  // would otherwise replay every historic supernova / BH-spawn / merger
  // ringdown in a single frame, spamming the screen with telegrapher
  // rings. While `silentCatchup` is true we still advance state (stars
  // die, remnants spawn) but skip the visual fanfare. Set per-frame
  // based on the cosmic-time gap since last update.
  private silentCatchup = true;
  private lastSeenCosmicT = -1;
  // Per-galaxy variation (seeded in the constructor) so no two look the same.
  private sgQv = SG_Q;              // self-gravity Toomre-Q
  private sgDiskMass = SG_DISK_MASS;
  private sgBhMass = SG_BH_MASS;
  private sgRd = SG_RD;
  // Self-gravity (PM N-body) state. sgActive = the disk has been seeded.
  private sgActive = false;
  private centralGrab: THREE.Mesh | null = null;
  // Where the stars are: their centre of mass (in-plane) and mean height. The
  // mass is deposited on the force grid about this point.
  private sgCx = 0; private sgCy = 0; private sgCz = 0;
  // Where the softened central mass sits: on the central black hole, or at
  // the stars' centre if the galaxy has none.
  private sgBx = 0; private sgBy = 0; private sgBz = 0;
  // Retained stock: positions, velocities, accelerations (xyz per particle),
  // the mass of one particle, the stock's centre, and the enclosed-mass tables
  // of the stock (about its centre) and of the stars (about theirs).
  private stP = new Float32Array(SG_STOCK_N * 3);
  private stV = new Float32Array(SG_STOCK_N * 3);
  private stA = new Float32Array(SG_STOCK_N * 3);
  private stMass = 0;
  private sgSx = 0; private sgSy = 0; private sgSz = 0;
  private stCum = new Float64Array(SG_STOCK_BINS + 1);
  // contact selection: shell fields, potential and mismatch, the work register
  private ctGb = new Float64Array(SG_STOCK_BINS + 1);
  private ctG = new Float64Array(SG_STOCK_BINS + 1);
  private ctPhi = new Float64Array(SG_STOCK_BINS + 1);
  private ctPsi = new Float64Array(SG_STOCK_BINS + 1);
  private ctDpsi = new Float64Array(SG_STOCK_BINS + 1);
  private ctSt = new Float64Array(SG_STOCK_BINS + 1);
  private ctRegister = 0;
  private ctAccepted = 0;
  private brCum = new Float64Array(SG_STOCK_BINS + 1);
  private holeHeld = false;             // the user is dragging the central hole (and the stock with it)
  private stShow = 0;                   // 0..1, how visible the stock is right now
  private stShowUntil = 0;              // wall time until which it stays shown after a drag
  private stPoints!: THREE.Points;
  private sgKhatRe: Float64Array | null = null;
  private sgKhatIm: Float64Array | null = null;
  private sgFft = new FFT2D(SG_PAD);
  private sgFftRe = new Float64Array(SG_PAD * SG_PAD);
  private sgFftIm = new Float64Array(SG_PAD * SG_PAD);
  private sgDens = new Float32Array(SG_GN * SG_GN);
  private sgFx = new Float32Array(SG_GN * SG_GN);
  private sgFz = new Float32Array(SG_GN * SG_GN);
  private sgMid = new Float32Array(SG_GN * SG_GN);      // local mid-plane height, relative to sgCy
  private sgMidNum = new Float32Array(SG_GN * SG_GN);
  private sgMidDen = new Float32Array(SG_GN * SG_GN);
  private sgMidTmp = new Float32Array(SG_GN * SG_GN);
  private sgMidSq = new Float32Array(SG_GN * SG_GN);
  private sgThick = new Float32Array(SG_GN * SG_GN);    // local rms thickness of the stellar sheet
  private sgThkStar = new Float32Array(N_STARS);        // ... sampled at each star
  private sgAx = new Float64Array(N_STARS);
  private sgAz = new Float64Array(N_STARS);
  private sgAy = new Float64Array(N_STARS);   // vertical
  private sgInitRrms = 1;
  private sgStats = { a2: 0, drift: 0, retained: 1, verdict: 'off' };
  // Starlight layer: the live star distribution rendered as a soft luminous
  // disk. The glow IS the actual mass field.
  // a₀ at the current epoch: a₀(z) = ε c H(z) (paper §15), in sim units.
  private a0Eff = A0_SIM;
  private a0AtInit = A0_SIM;
  private sgReseed = false;
  private sgStatTick = 0;
  private sgGlowTick = 0;
  private sgGlowTex!: THREE.DataTexture;
  private sgGlowMesh!: THREE.Mesh;
  private sgGlowMat!: THREE.ShaderMaterial;
  private sgGlowBytes = new Uint8Array(GLOW_N * GLOW_N * 4);
  private sgGlowDens = new Float32Array(GLOW_N * GLOW_N * 3);   // light per cell, RGB
  private sgGlowBlur = new Float32Array(GLOW_N * GLOW_N * 3);
  private sgGlowWide = new Float32Array(GLOW_W * GLOW_W * 3);
  private sgGlowWideT = new Float32Array(GLOW_W * GLOW_W * 3);
  private sgGlowHy = new Float32Array((GLOW_H + 1) * (GLOW_H + 1));   // height sums at the sheet's vertices
  private sgGlowHw = new Float32Array((GLOW_H + 1) * (GLOW_H + 1));   // and their weights
  private sgGlowHt = new Float32Array((GLOW_H + 1) * (GLOW_H + 1));   // scratch for smoothing
  private telegrapher = new TelegrapherField(2.0, new THREE.Color(0x9ee0ff));
  private manyPasts = new ManyPasts(new THREE.Color(0x9b8dff), 2.5);
  // Supernova flare pool — when a massive star dies it spawns one of
  // these expanding-fading sprites at its position so the explosion
  // reads as an actual fireball rather than a "dead pixel" point.
  private snFlares: { sp: THREE.Sprite; birthT: number; type: 'sn' | 'pn' }[] = [];
  private snFlareTex!: THREE.Texture;
  private snGroup = new THREE.Group();

  constructor(aspect: number, seed: number) {
    super(aspect);
    this.camera.position.set(0, R_GAL * 0.55, R_GAL * 1.05);
    this.camera.lookAt(0, 0, 0);

    const rng = mulberry32(hashStr(`galaxy|${seed}`));
    // Per-galaxy appearance/dynamics variation, from a separate stream so it
    // doesn't perturb the existing BH/disk seeding. Ranges stay near the
    // verified-stable values so every galaxy still reads as a galaxy.
    const vrng = mulberry32(hashStr(`galaxy-var|${seed}`));
    vrng(); vrng();   // two draws once used by the removed painted disk; kept so each galaxy's values below are unchanged
    this.sgQv       = 0.85 + vrng() * 0.25; // [0.85,1.10] bar strength (lower = stronger)
    this.sgDiskMass = 1300 + vrng() * 500;  // [1300,1800] disk self-gravity mass
    this.sgBhMass   = 55  + vrng() * 70;    // [55,125] central concentration
    this.sgRd       = 3.4 + vrng() * 1.0;   // [3.4,4.4] disk scale length (validated: tight + 99% retention)

    // --- Black holes ---
    // Central SMBH varies by seed: 85% have one (M ∈ ~5×10⁵..10¹⁰ M☉, log-uniform
    // → broad range from dwarf to supermassive). 15% galaxies are "quiescent"
    // and have no visible central BH (dwarf irregulars, some lenticulars).
    const hasCentral = rng() > 0.15;
    if (hasCentral) {
      // Sample log-uniformly so we get a realistic mix of dwarf, milky-way-class,
      // and M87-class BHs
      const logM = 5.5 + rng() * 4.0;   // log10(M / M☉) ∈ [5.5, 9.5]
      const massSolar = Math.pow(10, logM);
      // Visual radius shrunk to ~55% of the earlier mapping so the BH
      // sits in a richer surrounding field rather than dominating the
      // composition. The q-shell + photon ring + ambient haze all scale
      // off this `radius` so one number controls the whole BH footprint.
      const simMass = 200 + 2300 * (logM - 5.5) / 4.0;
      const radius  = 0.11 + 0.22 * (simMass - 200) / 2300;
      const diskScale = 0.65 + rng() * 0.7;
      const diskInner = (2.0 + rng() * 1.2) * diskScale;
      const diskOuter = diskInner + (3.5 + rng() * 5.0);
      const tilt      = (rng() - 0.5) * Math.PI * 0.8;
      // Palette driven by SMBH mass via Shakura-Sunyaev disk-temperature
      // scaling: T_eff ∝ M^(-1/4) at the inner stable orbit. Smaller
      // SMBHs run hotter and bluer; massive SMBHs run cooler and redder
      // / purpler. logM range [5.5, 9.5] maps linearly to "heat" ∈ [0,1]:
      //   heat = 1 → small (~10⁵·⁵ M☉) → blue-white outer disk
      //   heat = 0 → massive (~10⁹·⁵ M☉) → warm purple outer disk
      // Inner-disk peak temp is always white-yellow plasma (hot color).
      const heat = Math.max(0, Math.min(1, (9.5 - logM) / 4));
      const lerpHex = (aHex: string, bHex: string, t: number) =>
        new THREE.Color(aHex).lerp(new THREE.Color(bHex), t);
      const hot  = new THREE.Color('#fff4d8');
      const mid  = lerpHex('#ff7050', '#ffaa55', heat);   // massive → warm-red; small → yellow-orange
      const cool = lerpHex('#a060ff', '#7ad7ff', heat);   // massive → purple; small → cyan-blue
      const mesh = new BlackHole({
        radius, diskInner, diskOuter, diskTilt: tilt, hot, mid, cool
      });
      // Small central offset so even the "central" BH wanders a bit per seed
      const cx = (rng() - 0.5) * 1.5;
      const cz = (rng() - 0.5) * 1.5;
      mesh.position.set(cx, 0, cz);
      mesh.userData = { type: 'bh', index: 0 };
      this.scene.add(mesh);
      this.draggable.add(mesh);
      // Central halo: large (proportional to SMBH mass), parented so it
      // moves with the BH. Opacity driven in update().
      // Central SMBH halo: sized to the visible BH radius, not the
      // whole galaxy — anything larger looks like a glass dome.
      const halo = makeBHHalo(radius * 6);
      mesh.add(halo);
      // Invisible grab handle. The hole itself is only a few pixels wide from
      // most of the galaxy view; this keeps a finger-sized target on it.
      // Raycasts ignore visibility, so it is pickable but never drawn.
      this.centralGrab = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), new THREE.MeshBasicMaterial());
      this.centralGrab.visible = false;
      mesh.add(this.centralGrab);
      this.bhs.push({
        mesh,
        body: { id: 'bh-central', pos: [cx, 0, cz], vel: [0, 0, 0], mass: simMass, fixed: true },
        mass: simMass,
        realMassSolar: massSolar,
        isCentral: true,
        diskTiltAxis: new THREE.Vector3(1, 0, 0),
        diskTiltAngle: tilt,
        entHalo: halo
      });
    }

    // Stellar-mass BHs scattered through the disk (collapsed massive stars,
    // paper §21 same q→0 mechanism, smaller scale). Visibly hot per Hawking.
    const nStellar = 2 + Math.floor(rng() * 6);   // 2..7
    for (let i = 0; i < nStellar; i++) {
      const r   = 4 + rng() * (R_GAL - 6);
      const ang = rng() * Math.PI * 2;
      const x   = r * Math.cos(ang);
      const z   = r * Math.sin(ang);
      const y   = (rng() - 0.5) * 0.6;
      // Stellar BH masses 5..40 M☉ → sim mass small
      const massSolar = 5 + rng() * 35;
      const simMass   = 4 + rng() * 16;
      const radius    = 0.033 + 0.022 * (massSolar / 40);   // ~55% of prior scale
      const tilt      = (rng() - 0.5) * Math.PI;
      // Hotter Hawking glow for smaller BHs (T_H ∝ 1/M)
      const heat = 1 - (massSolar - 5) / 35;
      const hot  = new THREE.Color().setRGB(1, 0.85 + 0.15 * heat, 0.65 + 0.35 * heat);
      const mid  = new THREE.Color().setRGB(1, 0.55 - 0.15 * heat, 0.30 - 0.20 * heat);
      const cool = new THREE.Color('#ffb060');
      const mesh = new BlackHole({
        radius,
        diskInner: 2.2, diskOuter: 5.5,
        diskTilt: tilt,
        hot, mid, cool
      });
      mesh.position.set(x, y, z);
      mesh.userData = { type: 'bh', index: this.bhs.length };
      this.scene.add(mesh);
      this.draggable.add(mesh);
      // Initial tangential velocity ≈ Keplerian circular speed around the
      // central SMBH so the stellar BH starts on roughly-stable orbit.
      // If there's no central, just sit and feel each other's gravity.
      let vx = 0, vy = 0, vz = 0;
      const cMass = this.centralMass();
      if (cMass > 0) {
        const vc = this.circularSpeed(r);
        const sgn = rng() < 0.5 ? -1 : 1;    // mix orbit directions for variety
        vx = -sgn * Math.sin(ang) * vc;
        vz =  sgn * Math.cos(ang) * vc;
      }
      const halo = makeBHHalo(radius * 5);
      mesh.add(halo);
      this.bhs.push({
        mesh,
        body: {
          id: `bh-stellar-${i}`,
          pos: [x, y, z],
          vel: [vx, vy, vz],
          mass: simMass,
          fixed: false             // stellar BHs are now dynamic
        },
        mass: simMass,
        realMassSolar: massSolar,
        isCentral: false,
        diskTiltAxis: new THREE.Vector3(1, 0, 0),
        diskTiltAngle: tilt,
        entHalo: halo
      });
    }

    // Halo (entanglement overlay)
    this.haloMesh = new THREE.Sprite(new THREE.SpriteMaterial({
      map: radialGlow(512, 'rgba(0,0,0,0)', 'rgba(122,215,255,0.6)', 'rgba(122,215,255,0)'),
      blending: THREE.AdditiveBlending,
      depthWrite: false, transparent: true, opacity: 0
    }));
    this.haloMesh.scale.setScalar(R_GAL * 3.8);
    this.scene.add(this.haloMesh);


    // Self-gravity starlight: the live star distribution, binned on a fine
    // grid and smoothed, drawn as unresolved light under the star points. Its
    // structure (bar, arms, lopsidedness) is the REAL evolving distribution,
    // not artwork. Brightness and colour in each patch are the summed light of
    // the stellar populations there (sgRefreshGlow): warm where they are old,
    // blue-white where stars formed recently.
    this.sgGlowTex = new THREE.DataTexture(this.sgGlowBytes, GLOW_N, GLOW_N, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.sgGlowTex.magFilter = THREE.LinearFilter;
    this.sgGlowTex.minFilter = THREE.LinearFilter;
    this.sgGlowMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,   // light is seen from below the disk as well as above
      uniforms: {
        dens:      { value: this.sgGlowTex },
        coreColor: { value: new THREE.Color('#fff0d2') },
        midColor:  { value: new THREE.Color('#ffd9a6') },
        edgeColor: { value: new THREE.Color('#8fb4ff') },
        alphaGlobal: { value: 1.0 },
        texel: { value: 1 / GLOW_N },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          // Texture row 0 is the low-z edge of the grid; after the mesh is laid
          // flat that edge is uv.y = 1, so v is flipped to keep the light under
          // the stars that made it.
          vUv = vec2(uv.x, 1.0 - uv.y);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D dens;
        uniform vec3 coreColor, midColor, edgeColor;
        uniform float alphaGlobal, texel;
        varying vec2 vUv;
        void main() {
          // 5-tap tent so individual texels never show
          vec3 c = 0.36 * texture2D(dens, vUv).rgb
                 + 0.16 * (texture2D(dens, vUv + vec2(texel, 0.0)).rgb + texture2D(dens, vUv - vec2(texel, 0.0)).rgb
                         + texture2D(dens, vUv + vec2(0.0, texel)).rgb + texture2D(dens, vUv - vec2(0.0, texel)).rgb);
          float d = max(c.r, max(c.g, c.b));
          float r01 = length(vUv - 0.5) * 2.0;
          // Brightness rises faster than density at the faint end, so the
          // outskirts fall to black instead of forming a flat plate.
          float b = d * sqrt(d) * (1.7 - 0.7 * d);
          // The star points and the black hole already blaze at the very
          // centre; hold the glow back there.
          b *= mix(0.45, 1.0, smoothstep(0.02, 0.16, r01));
          vec3 col = d > 1e-4 ? c / d : vec3(0.0);
          float edge = 1.0 - smoothstep(0.85, 1.0, r01);
          gl_FragColor = vec4(col, b * edge * 0.6 * alphaGlobal);
        }
      `
    });
    // Subdivided so the sheet can follow the stars' local height (sgRefreshGlow).
    const glowGeom = new THREE.PlaneGeometry(2 * this.sgSpan(), 2 * this.sgSpan(), GLOW_H, GLOW_H);
    this.sgGlowMesh = new THREE.Mesh(glowGeom, this.sgGlowMat);
    this.sgGlowMesh.rotation.x = -Math.PI / 2;
    this.sgGlowMesh.visible = false;
    (this.sgGlowMesh as any).raycast = () => {};   // never intercepts picks
    this.scene.add(this.sgGlowMesh);

    // The retained stock, drawn as faint cyan points. It has no light of its
    // own: this is a visualisation of where the stock's mass is. Shown with
    // the stock toggle, and whenever the stock is being moved.
    const stGeom = new THREE.BufferGeometry();
    stGeom.setAttribute('position', new THREE.BufferAttribute(this.stP, 3).setUsage(THREE.DynamicDrawUsage));
    this.stPoints = new THREE.Points(stGeom, new THREE.PointsMaterial({
      // Fixed small size on screen: with perspective scaling the nearest
      // points balloon into blobs when the camera is inside the stock.
      color: 0x58d6ff, size: 3, sizeAttenuation: false, transparent: true, opacity: 0,
      depthWrite: false, blending: THREE.AdditiveBlending,
      map: radialGlow(32, '#ffffff', '#9fe6ff', 'rgba(0,0,0,0)'),   // round, soft points
    }));
    this.stPoints.frustumCulled = false;
    this.stPoints.visible = false;
    (this.stPoints as any).raycast = () => {};   // never intercepts picks
    this.scene.add(this.stPoints);


    // Stars — points with per-vertex color
    this.starGeom = new THREE.BufferGeometry();
    const positions = new Float32Array(N_STARS * 3);
    const colors    = new Float32Array(N_STARS * 3);

    for (let i = 0; i < N_STARS; i++) {
      // Placeholder position: the disk is seeded in equilibrium by sgInit()
      // on the first update, which overwrites it.
      const u = rng();
      const gr = R_GAL * (0.05 + 0.95 * Math.pow(u, 0.65));
      const phase0 = rng() * Math.PI * 2;
      const x = gr * Math.cos(phase0), z = gr * Math.sin(phase0);
      const y = (rng() - 0.5) * 0.5 * Math.exp(-gr / 6);

      positions[i * 3 + 0] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;

      // (Four draws kept so the seeded sequence below is unchanged; they used
      // to pick an arbitrary colour.)
      rng(); rng(); rng(); rng();
      const c = new THREE.Color(0, 0, 0);   // filled in from the star's mass below

      // Placeholder velocity (overwritten by sgInit()).
      const vCirc = this.circularSpeed(gr);
      const thetaInit = Math.atan2(z, x);
      const body: Body = {
        id: `star-${i}`,
        pos: [x, y, z],
        vel: [-Math.sin(thetaInit) * vCirc, 0, Math.cos(thetaInit) * vCirc],
        mass: 0.0001    // negligible relative to BH; stars are test particles
      };
      // Stellar lifecycle. Mass from Salpeter IMF; birth time spread across
      // the first 800 Myr so the population doesn't all ignite together
      // (looks like a sequence of supernovas firing as time advances).
      const mass = imfSample(rng);
      const birth = sfhSample(rng());       // Gyr, from the star-formation history
      // Appearance from the mass: luminosity, radius, temperature, colour.
      const lum = msLuminosity(mass), temp = effTemp(lum, msRadius(mass));
      const [cr, cg, cb] = blackbodyRGB(temp);
      c.setRGB(cr, cg, cb);
      colors[i * 3] = 0; colors[i * 3 + 1] = 0; colors[i * 3 + 2] = 0;
      this.stars.push({
        body, baseColor: c, lum, temp,
        lookB: Math.min(STAR_B_MAX, Math.max(STAR_B_MIN, STAR_GAIN * Math.pow(lum, lum < 1 ? STAR_B_FAINT : STAR_B_EXP))),
        lookS: Math.min(STAR_S_MAX, Math.max(STAR_S_MIN, STAR_SIZE * Math.pow(lum, STAR_S_EXP))),
        mass, birth,
        lifetime: mainSeqLifetime(mass),
        state: 'main',
        deathT: Infinity,
        spawnedBH: false,
        yOff: y,
      });
    }

    this.posAttr = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(colors, 3);
    this.starGeom.setAttribute('position', this.posAttr);
    this.starGeom.setAttribute('color', this.colAttr);

    // Per-star size on screen and spike strength (see starLook()).
    this.szAttr = new THREE.BufferAttribute(new Float32Array(N_STARS * 2), 2).setUsage(THREE.DynamicDrawUsage);
    this.starGeom.setAttribute('sz', this.szAttr);
    // Each star is drawn the way a camera records a point of light: a tight
    // core, a faint halo, and for the brightest ones diffraction spikes. The
    // colour and brightness come from the star (starLook); the shape of the
    // blur and the spikes are camera optics, not physics.
    this.starMaterial = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uViewH: { value: 720 }, uOpacity: { value: 1 } },
      vertexShader: `
        attribute vec3 color;
        attribute vec2 sz;            // x: glow diameter in world units, y: spike strength 0..1
        uniform float uViewH;
        varying vec3 vCol;
        varying float vSpike, vGrow, vFade;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          float px = sz.x * uViewH * 0.5 / max(0.001, -mv.z);
          // Below about 2 px a star cannot get smaller, so it gets fainter
          // instead. (Fading gently, not with the area: strictly the light
          // should fall with the area, but then the dwarfs that make up most
          // of the galaxy vanish from a wide view.)
          float minPx = 2.0;
          vFade = px < minPx ? sqrt(px / minPx) : 1.0;
          vGrow = 1.0 + 6.0 * sz.y;   // room for the spikes
          vSpike = sz.y;
          vCol = color;
          gl_PointSize = min(max(px, minPx) * vGrow, 256.0);
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        varying vec3 vCol;
        varying float vSpike, vGrow, vFade;
        void main() {
          vec2 p = (gl_PointCoord - 0.5) * 2.0 * vGrow;      // in units of the star's glow radius
          float r2 = dot(p, p);
          float core = exp(-r2 * 3.5);
          float halo = 0.10 / (1.0 + r2 * 5.0);
          vec2 a = abs(p);
          float spikes = vSpike * 0.30 * (exp(-a.y * 10.0) * exp(-a.x * 0.75) + exp(-a.x * 10.0) * exp(-a.y * 0.75));
          float edge = 1.0 - smoothstep(0.72, 1.0, max(a.x, a.y) / vGrow);
          float I = (core + halo + spikes) * edge * vFade * uOpacity;
          gl_FragColor = vec4(vCol * I, 1.0);
        }
      `
    });
    this.points = new THREE.Points(this.starGeom, this.starMaterial);
    {
      const size = new THREE.Vector2();
      this.points.onBeforeRender = (renderer) => {
        renderer.getDrawingBufferSize(size);
        (this.starMaterial.uniforms.uViewH as { value: number }).value = size.y;
      };
    }
    this.points.userData = { type: 'starcloud' };
    this.scene.add(this.points);
    // Stars are clickable for focus-pin (drill into THIS star's system).
    // Adding the Points cloud to the draggable group lets Drag.ts raycast
    // hit individual stars; pick() below resolves intersection.index → star.
    this.draggable.add(this.points);

    // Starlight off the sheet. The soft glow is drawn on a sheet that follows
    // the disk's mid-plane, which is right while the stars stay near it. A
    // parcel thrown well above or below the disk takes its light with it: it
    // is drawn there as a wide, faint blob, and that light is removed from the
    // sheet. Same population light, just placed where the parcel is.
    this.hzAttr = new THREE.BufferAttribute(new Float32Array(N_STARS), 1).setUsage(THREE.DynamicDrawUsage);
    {
      const hazeGeom = new THREE.BufferGeometry();
      hazeGeom.setAttribute('position', this.posAttr);
      hazeGeom.setAttribute('hz', this.hzAttr);
      this.hazeMat = new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
        uniforms: { uViewH: { value: 720 }, uGain: { value: 0 }, uColor: { value: new THREE.Color(1, 0.8, 0.65) } },
        vertexShader: `
          attribute float hz;
          uniform float uViewH;
          varying float vI;
          void main() {
            if (hz < 0.01) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; vI = 0.0; return; }
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            gl_Position = projectionMatrix * mv;
            float px = HAZE_SIZE * uViewH * 0.5 / max(0.001, -mv.z);
            float shown = min(px, 220.0);
            vI = hz * (px * px) / (shown * shown);     // a clamped blob keeps its total light
            gl_PointSize = shown;
          }
        `.replace('HAZE_SIZE', HAZE_SIZE.toFixed(2)),
        fragmentShader: `
          uniform float uGain; uniform vec3 uColor;
          varying float vI;
          void main() {
            vec2 p = (gl_PointCoord - 0.5) * 2.0;
            float r2 = dot(p, p);
            if (r2 > 1.0) discard;
            gl_FragColor = vec4(uColor * (uGain * vI * exp(-r2 * 4.0) * (1.0 - r2)), 1.0);
          }
        `
      });
      this.haze = new THREE.Points(hazeGeom, this.hazeMat);
      this.haze.frustumCulled = false;
      this.haze.visible = false;
      (this.haze as any).raycast = () => {};   // never intercepts picks
      const size = new THREE.Vector2();
      this.haze.onBeforeRender = (renderer) => { renderer.getDrawingBufferSize(size); (this.hazeMat.uniforms.uViewH as { value: number }).value = size.y; };
      this.scene.add(this.haze);
    }

    // Single "picked star" sprite that flies under the cursor when grabbing a star
    this.picked = new THREE.Sprite(new THREE.SpriteMaterial({
      map: radialGlow(128, '#ffffff', '#ffd080', 'rgba(0,0,0,0)'),
      color: 0xffffff,
      blending: THREE.AdditiveBlending,
      depthWrite: false, transparent: true, opacity: 0
    }));
    this.picked.scale.setScalar(0.4);
    this.picked.userData = { type: 'star-picker', index: -1 };
    this.scene.add(this.picked);

    // Entanglement field lines — denser, 3 polar bands so the network reads
    // as a 3D structure rather than just a flat fan. Parented to a group
    // we'll position on the central BH each frame so they FOLLOW it when
    // dragged.
    const lineCount = 96;
    const segs = 36;
    const bands = 3;        // 3 polar bands → fuller-looking 3D network
    const totSegs = lineCount * bands * (segs - 1);
    const linePositions = new Float32Array(totSegs * 2 * 3);
    const lineGeom = new THREE.BufferGeometry();
    let pi = 0;
    for (let b = 0; b < bands; b++) {
      const polar = (b - (bands - 1) / 2) * 0.55;   // -0.55, 0, +0.55 rad
      const cp = Math.cos(polar), sp = Math.sin(polar);
      for (let l = 0; l < lineCount; l++) {
        const ang = (l / lineCount) * Math.PI * 2 + b * 0.13;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        for (let s = 0; s < segs - 1; s++) {
          const r1 = Math.pow(s     / segs, 1.4) * R_GAL * 2.4;
          const r2 = Math.pow((s+1) / segs, 1.4) * R_GAL * 2.4;
          const wave = Math.sin((s / segs) * 7 + l * 0.7 + b) * 0.35;
          linePositions[pi++] = r1 * ca * cp;
          linePositions[pi++] = r1 * sp + wave;
          linePositions[pi++] = r1 * sa * cp;
          linePositions[pi++] = r2 * ca * cp;
          linePositions[pi++] = r2 * sp + wave * 1.1;
          linePositions[pi++] = r2 * sa * cp;
        }
      }
    }
    lineGeom.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
    this.flMaterial = new THREE.LineBasicMaterial({
      color: 0x7ad7ff, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false
    });
    this.fieldLines = new THREE.LineSegments(lineGeom, this.flMaterial);
    // Group so we can move the entanglement structure with the central BH
    this.entGroup = new THREE.Group();
    this.entGroup.add(this.fieldLines);
    this.scene.add(this.entGroup);

    // Telegrapher wave group — emits when objects are flicked
    this.scene.add(this.telegrapher.group);
    this.scene.add(this.manyPasts.group);
    this.snFlareTex = radialGlow(256, 'rgba(255,255,255,1)', 'rgba(255,180,90,0.6)', 'rgba(255,40,20,0)');
    this.scene.add(this.snGroup);

    // Focus reticle on the star the camera ray is pointing at
    this.focusReticle = new THREE.Sprite(new THREE.SpriteMaterial({
      map: radialGlow(256, 'rgba(0,0,0,0)', 'rgba(122,215,255,0.45)', 'rgba(122,215,255,0)'),
      color: 0x7ad7ff,
      blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: false,
      transparent: true, opacity: 0.5
    }));
    this.focusReticle.scale.setScalar(0.8);
    this.focusReticle.visible = false;
    this.scene.add(this.focusReticle);
  }

  // Total mass at galactic centre — drives initial circular speeds for star
  // placement. Stellar-mass BHs are negligible vs. the SMBH at this scale.
  // Coalesce close BH pairs. Previously we used rs ∝ M which made the
  // SMBH's effective merger radius huge (~28 sim units for a 2,000-mass
  // SMBH) and ate every stellar BH that wandered into the inner disk.
  // Switched to rs ∝ √M so each BH's merger reach is proportional to its
  // visual radius, not its raw mass. Two BHs merge when their summed
  // reach exceeds the centre-to-centre distance.
  private mergeBHs() {
    const RS_SCALE = 0.04;     // sim units per √(mass)
    let merged = false;
    outer:
    for (let i = 0; i < this.bhs.length; i++) {
      for (let j = i + 1; j < this.bhs.length; j++) {
        const a = this.bhs[i], b = this.bhs[j];
        const dx = a.body.pos[0] - b.body.pos[0];
        const dy = a.body.pos[1] - b.body.pos[1];
        const dz = a.body.pos[2] - b.body.pos[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        const rs = RS_SCALE * (Math.sqrt(a.mass) + Math.sqrt(b.mass));
        if (d2 < rs * rs) {
          // Heavier survives; lighter gets absorbed. Momentum conserved.
          const keep = a.mass >= b.mass ? a : b;
          const gone = a.mass >= b.mass ? b : a;
          const M = keep.mass + gone.mass;
          for (let k = 0; k < 3; k++) {
            keep.body.pos[k] = (keep.mass * keep.body.pos[k] + gone.mass * gone.body.pos[k]) / M;
            keep.body.vel[k] = (keep.mass * keep.body.vel[k] + gone.mass * gone.body.vel[k]) / M;
          }
          keep.mass = M;
          keep.body.mass = M;
          keep.realMassSolar += gone.realMassSolar;
          keep.mesh.position.set(keep.body.pos[0], keep.body.pos[1], keep.body.pos[2]);
          // Merger ringdown — telegrapher front propagating at substrate-c
          // (skipped during the first-tick catch-up so historic mergers
          // don't all ring at once.)
          if (!this.silentCatchup) {
            this.telegrapher.emit(keep.mesh.position.clone(), R_GAL * 1.6, 1.4);
          }
          this.disposeBH(gone);
          merged = true;
          break outer;
        }
      }
    }
    return merged;
  }

  // Remove a BHView from the scene + draggable group + bhs[], dispose
  // its GPU resources, and re-index userData on the remaining BHs so
  // pick/hover still resolve to the right index. Shared by the merger
  // path and the scrub-back resurrection path below.
  private disposeBH(bh: BHView) {
    this.scene.remove(bh.mesh);
    this.draggable.remove(bh.mesh);
    bh.mesh.traverse(o => {
      const g = (o as any).geometry; if (g?.dispose) g.dispose();
      const m = (o as any).material;
      if (Array.isArray(m)) m.forEach((x: any) => x.dispose?.());
      else m?.dispose?.();
    });
    const idx = this.bhs.indexOf(bh);
    if (idx >= 0) {
      this.bhs.splice(idx, 1);
      for (let k = 0; k < this.bhs.length; k++) this.bhs[k].mesh.userData.index = k;
    }
  }

  // Find and dispose the stellar BH spawned from a given supernova
  // progenitor. Called when cosmic time is scrubbed back across the
  // star's death so the BH that "shouldn't exist yet" goes away too.
  private removeStellarBHFor(star: Star) {
    const targetId = `bh-sn-${star.body.id}`;
    const bh = this.bhs.find(b => b.body.id === targetId);
    if (bh) this.disposeBH(bh);
  }

  // Spawn an expanding-fading explosion sprite at the dying star's
  // position. Massive stars get a bigger, hotter SN flare; low-mass
  // get a softer planetary-nebula glow. Drives the "this is actually
  // a supernova, not a bright pixel" reading.
  private spawnSNFlare(s: Star, tG: number) {
    // Historic deaths skip the visual — the regime mounted at present-day
    // and we don't want to replay every supernova from the past 13 Gyr.
    if (this.silentCatchup) return;
    const type: 'sn' | 'pn' = s.mass >= SUPERNOVA_MASS ? 'sn' : 'pn';
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.snFlareTex,
      color: type === 'sn' ? new THREE.Color(1.6, 1.4, 1.0) : new THREE.Color(1.0, 0.8, 1.3),
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      opacity: 1
    }));
    sp.position.set(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
    sp.scale.setScalar(0.4);
    this.snGroup.add(sp);
    this.snFlares.push({ sp, birthT: tG, type });
  }

  // Per-frame animation of active SN flares. Called from update(). Each
  // flare scales up rapidly, peaks, then fades. Recycled when faded.
  private updateSNFlares(tG: number) {
    const SN_DUR = 0.0015;     // Gyr of visible explosion (~1.5 Myr)
    for (let i = this.snFlares.length - 1; i >= 0; i--) {
      const f = this.snFlares[i];
      const age = tG - f.birthT;
      if (age < 0 || age > SN_DUR) {
        this.snGroup.remove(f.sp);
        (f.sp.material as THREE.SpriteMaterial).dispose();
        this.snFlares.splice(i, 1);
        continue;
      }
      const frac = age / SN_DUR;
      // Scale: rapid expansion in the first 20 %, then plateau, then
      // gentle further growth as the shell propagates
      const maxScale = f.type === 'sn' ? 4.5 : 2.0;
      const scale = 0.4 + maxScale * Math.min(1, frac * 5);
      // Opacity: peaks early, fades over the rest
      const op = f.type === 'sn'
        ? Math.max(0, 1 - Math.pow(frac, 0.7))
        : Math.max(0, 0.7 * (1 - frac));
      f.sp.scale.setScalar(scale);
      (f.sp.material as THREE.SpriteMaterial).opacity = op;
    }
  }

  // Core-collapse supernova: take the dying star's position + velocity,
  // emit a telegrapher ringdown, push a new stellar BH (a few M☉) into the
  // dynamics. The new BH then orbits / merges with other BHs naturally.
  private spawnStellarBHFromSupernova(s: Star) {
    // Catch-up suppression: a freshly mounted galaxy at present-day cosmic
    // time would otherwise spawn one stellar BH for *every* historic
    // supernova (≈ 0.5% of 3,500 stars ≈ 18 extras) in a single frame on
    // top of the constructor's 2–7 initial BHs. Those tend to land close
    // enough to one another (or to the SMBH's merger reach) that mergers
    // cascade immediately. We mark spawnedBH=true so the forward state
    // machine doesn't double-spawn if we later cross this star's death;
    // the actual BH mesh is only created in normal forward play.
    if (this.silentCatchup) return;

    // Remnant mass ≈ 30 % of initial (rest blown off in the explosion)
    const remMsun  = Math.max(3, s.mass * 0.30);
    const simMass  = 3 + (remMsun - 3) * 0.5;       // sim-mass scale
    const radius   = 0.028 + 0.017 * (remMsun / 30);   // ~55% of prior scale
    // Younger (hotter) BHs visually
    const hot = new THREE.Color(1, 0.95, 0.85);
    const mid = new THREE.Color(1, 0.55, 0.30);
    const cool = new THREE.Color('#ffa050');
    const mesh = new BlackHole({
      radius, diskInner: 2.2, diskOuter: 5.0,
      diskTilt: Math.random() * Math.PI, hot, mid, cool
    });
    mesh.position.set(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
    mesh.userData = { type: 'bh', index: this.bhs.length };
    this.scene.add(mesh);
    this.draggable.add(mesh);
    const halo = makeBHHalo(radius * 5);
    mesh.add(halo);
    this.bhs.push({
      mesh,
      body: {
        id: `bh-sn-${s.body.id}`,
        pos: [s.body.pos[0], s.body.pos[1], s.body.pos[2]],
        vel: [s.body.vel[0], s.body.vel[1], s.body.vel[2]],
        mass: simMass,
        fixed: false
      },
      mass: simMass,
      realMassSolar: remMsun,
      isCentral: false,
      diskTiltAxis: new THREE.Vector3(1, 0, 0),
      diskTiltAngle: 0,
      entHalo: halo
    });
    // Supernova ringdown — skip during the first-tick catch-up so
    // a freshly-mounted galaxy doesn't burst with historic ringdowns.
    if (!this.silentCatchup) {
      this.telegrapher.emit(mesh.position.clone(), R_GAL * 1.3, 1.2);
    }
  }

  private centralMass(): number {
    const central = this.bhs.find(b => b.isCentral);
    return central?.mass ?? 0;
  }

  private circularSpeed(r: number): number {
    // Enclosed-mass RAR rotation curve. Mass = a softened central bulge
    // (Plummer core, so no Keplerian cusp) + an exponential stellar disk. Both
    // enclosed-mass terms grow from ~0 at the centre, so the curve RISES from
    // the centre, peaks, then flattens — the real-galaxy shape — instead of the
    // point-mass Keplerian decline. The paper's exponential RAR (§15) maps the
    // enclosed baryonic g_bar to g_obs, so the deep-MOND Tully–Fisher tail
    // (fixed by the TOTAL mass) is unchanged. No central SMBH → soft floor.
    const Mtot    = Math.max(this.centralMass(), 60);
    const Rd      = R_GAL * 0.28;                 // exponential disk scale length
    const rc      = R_GAL * 0.06;                 // bulge core radius (softening)
    const fBulge  = 0.25;                         // bulge fraction of total mass
    const x       = r / Rd;
    const diskEnc  = 1 - (1 + x) * Math.exp(-x);  // 0 at centre → 1 far out
    const bulgeEnc = (r * r * r) / Math.pow(r * r + rc * rc, 1.5);  // Plummer, 0 → 1
    const Menc    = Mtot * (fBulge * bulgeEnc + (1 - fBulge) * diskEnc);
    const gBar    = G_SIM * Menc / Math.max(r * r, 1e-3);
    const y       = gBar / this.a0Eff;
    const gObs    = nuRAR(y) * gBar;
    return Math.sqrt(gObs * Math.max(r, 0.1));
  }

  // ============================ Self-gravity ============================
  // Particle-mesh (CIC) in-plane gravity on a grid centred on the SMBH, plus a
  // light central point mass, all RAR-boosted, integrated with velocity-Verlet.
  // Ported from the verified /tmp prototype. Read selfGravityStats() for health.
  selfGravityStats() { return this.sgStats; }

  private sgGauss(): number {
    return Math.sqrt(-2 * Math.log(Math.random() + 1e-12)) * Math.cos(6.2831853 * Math.random());
  }
  private sgSpan() { return R_GAL * 1.6; }
  private sgCell() { return 2 * this.sgSpan() / SG_GN; }

  // Softened point-mass kernel on the padded grid, stored as the transform
  // of K_x + i K_z (see sgField).
  private sgBuildKernel() {
    const N = SG_GN, P = SG_PAD, cell = this.sgCell(), eps = SG_EPS_CELLS * cell;
    const re = new Float64Array(P * P), im = new Float64Array(P * P);
    for (let dj = -(N - 1); dj <= N - 1; dj++) for (let di = -(N - 1); di <= N - 1; di++) {
      const X = di * cell, Z = dj * cell, r2 = X * X + Z * Z + eps * eps;
      const inv = 1 / Math.sqrt(r2), inv3 = inv * inv * inv;
      const q = ((dj + P) % P) * P + ((di + P) % P);
      re[q] = -G_SIM * X * inv3;   // attractive
      im[q] = -G_SIM * Z * inv3;
    }
    this.sgFft.run(re, im, false);
    this.sgKhatRe = re; this.sgKhatIm = im;
  }

  // Deposit star mass (CIC) and convolve with the kernel → in-plane force field.
  private sgField(cx: number, cz: number) {
    const N = SG_GN, span = this.sgSpan(), inv = 1 / this.sgCell();
    const ox = cx - span, oz = cz - span, dens = this.sgDens, m = this.sgDiskMass / N_STARS;
    const hy = this.sgMidNum, h2 = this.sgMidSq, cy = this.sgCy;
    dens.fill(0); hy.fill(0); h2.fill(0);
    for (const s of this.stars) {
      if (s.state === 'absorbed') continue;
      const fx = (s.body.pos[0] - ox) * inv, fz = (s.body.pos[2] - oz) * inv, y = s.body.pos[1] - cy;
      const i0 = Math.floor(fx), j0 = Math.floor(fz), tx = fx - i0, tz = fz - j0;
      let w: number, q: number;
      if (i0 >= 0 && i0 < N && j0 >= 0 && j0 < N) { w = m * (1 - tx) * (1 - tz); q = j0 * N + i0; dens[q] += w; hy[q] += w * y; h2[q] += w * y * y; }
      if (i0 + 1 < N && j0 >= 0 && j0 < N) { w = m * tx * (1 - tz); q = j0 * N + i0 + 1; dens[q] += w; hy[q] += w * y; h2[q] += w * y * y; }
      if (i0 >= 0 && i0 < N && j0 + 1 < N) { w = m * (1 - tx) * tz; q = (j0 + 1) * N + i0; dens[q] += w; hy[q] += w * y; h2[q] += w * y * y; }
      if (i0 + 1 < N && j0 + 1 < N) { w = m * tx * tz; q = (j0 + 1) * N + i0 + 1; dens[q] += w; hy[q] += w * y; h2[q] += w * y * y; }
    }
    // Local mid-plane of the stellar sheet: the mass-weighted mean height of
    // the stars around each cell (smoothed over about three cells), as an
    // offset from the galaxy's mean height. The sheet's vertical pull acts
    // toward this, so each part of the disk is held to its neighbours and not
    // to the galaxy-wide average. Thinly populated cells relax to the mean.
    {
      const den = this.sgMidDen, tmp = this.sgMidTmp, mid = this.sgMid, top = N - 1;
      den.set(dens);
      for (const f of [hy, h2, den]) {
        for (let pass = 0; pass < 3; pass++) {
          for (let j = 0; j < N; j++) {
            const r = j * N;
            for (let i = 0; i < N; i++) tmp[r + i] = 0.25 * f[r + (i > 0 ? i - 1 : i)] + 0.5 * f[r + i] + 0.25 * f[r + (i < top ? i + 1 : i)];
          }
          for (let j = 0; j < N; j++) {
            const up = (j > 0 ? j - 1 : j) * N, c = j * N, dn = (j < top ? j + 1 : j) * N;
            for (let i = 0; i < N; i++) f[c + i] = 0.25 * tmp[up + i] + 0.5 * tmp[c + i] + 0.25 * tmp[dn + i];
          }
        }
      }
      const few = 2 * m;                                     // about two stars' worth of mass
      const thick = this.sgThick;
      for (let q = 0; q < N * N; q++) {
        mid[q] = hy[q] / (den[q] + few);
        // local thickness of the sheet: rms height about that mid-plane
        thick[q] = den[q] > few ? Math.sqrt(Math.max(0, h2[q] / den[q] - mid[q] * mid[q])) : 0;
      }
    }
    // Convolve with the softened point-mass kernel by FFT. The density is
    // zero-padded to SG_PAD² so the periodic transform reproduces the
    // isolated (open-boundary) sum exactly; F_x and F_z come out of ONE
    // inverse transform as the real and imaginary parts of F_x + i F_z.
    const P = SG_PAD, re = this.sgFftRe, im = this.sgFftIm, kr = this.sgKhatRe!, ki = this.sgKhatIm!;
    re.fill(0); im.fill(0);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) re[j * P + i] = dens[j * N + i];
    this.sgFft.run(re, im, false);
    for (let q = 0; q < P * P; q++) {
      const a = re[q], b = im[q];
      re[q] = a * kr[q] - b * ki[q];
      im[q] = a * ki[q] + b * kr[q];
    }
    this.sgFft.run(re, im, true);
    const Fx = this.sgFx, Fz = this.sgFz;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { Fx[j * N + i] = re[j * P + i]; Fz[j * N + i] = im[j * P + i]; }
  }

  // Bilinear (CIC) sample of the force field at world (x,z).
  private sgSample(x: number, z: number, cx: number, cz: number): [number, number] {
    const N = SG_GN, span = this.sgSpan(), inv = 1 / this.sgCell();
    const ox = cx - span, oz = cz - span, fx = (x - ox) * inv, fz = (z - oz) * inv;
    const i0 = Math.floor(fx), j0 = Math.floor(fz), tx = fx - i0, tz = fz - j0;
    const Fx = this.sgFx, Fz = this.sgFz;
    const cl = (a: number) => (a < 0 ? 0 : a >= N ? N - 1 : a);
    const k00 = cl(j0) * N + cl(i0), k10 = cl(j0) * N + cl(i0 + 1), k01 = cl(j0 + 1) * N + cl(i0), k11 = cl(j0 + 1) * N + cl(i0 + 1);
    const gx = (Fx[k00] * (1 - tx) + Fx[k10] * tx) * (1 - tz) + (Fx[k01] * (1 - tx) + Fx[k11] * tx) * tz;
    const gz = (Fz[k00] * (1 - tx) + Fz[k10] * tx) * (1 - tz) + (Fz[k01] * (1 - tx) + Fz[k11] * tx) * tz;
    return [gx, gz];
  }

  // Newtonian field of the baryons at a point in the plane: PM mesh of the
  // stars about their centre (cx, cz), the softened central mass at (bx, bz),
  // and the analytic enclosed-mass pull near and beyond the mesh edge (the
  // mesh truncates at sgSpan(), which would strand outliers on a force cliff).
  private sgNewton(x: number, z: number, cx: number, cz: number, bx = cx, bz = cz, withCentral = true): [number, number] {
    const X = x - cx, Z = z - cz;
    let [gx, gz] = this.sgSample(x, z, cx, cz);
    if (withCentral) {
      const BX = x - bx, BZ = z - bz;
      const q = 1 / Math.sqrt(BX * BX + BZ * BZ + SG_BH_SOFT2), fb = G_SIM * this.sgBhMass * q * q * q;
      gx -= fb * BX; gz -= fb * BZ;
    }
    const r = Math.sqrt(X * X + Z * Z) + 1e-6, span = this.sgSpan(), w0 = 0.78 * span;
    if (r > w0) {
      const x1 = r / this.sgRd;
      const Menc = this.sgBhMass + this.sgDiskMass * (1 - (1 + x1) * Math.exp(-x1));
      const gFar = G_SIM * Menc / (r * r);
      const w = Math.min(1, (r - w0) / (span - w0));
      gx = (1 - w) * gx + w * (-gFar * X / r);
      gz = (1 - w) * gz + w * (-gFar * Z / r);
    }
    return [gx, gz];
  }

  // ---------------------------- Retained stock ----------------------------
  // Paper App. O.3. Each galaxy carries a positive, conserved stock that moves
  // as collisionless matter in the common potential, self-gravity included.
  // Its equilibrium is the response law: the stock's pull is n* times the
  // baryonic pull, n* = 1/(e^x − 1), x = √(g_b/a₀). The stock IS the response,
  // so no formula-based extra pull is added on top of it.
  //
  // Method (as in the paper's own spherical runs): the stock is a set of equal
  // particles in 3D. Each component's pull on the other, and the stock's on
  // itself, is the monopole of its mass about its own centre (shell theorem),
  // read from a radial table rebuilt every step. The paper's contact selection,
  // which steers the stock back to the law over about an orbital period, is
  // not included: between seedings the stock evolves by gravity alone.

  /** Mass inside radius r from a cumulative table (linear between nodes). */
  private stEnclosed(tab: Float64Array, r: number): number {
    const f = r * (SG_STOCK_BINS / SG_STOCK_RMAX);
    if (f >= SG_STOCK_BINS) return tab[SG_STOCK_BINS];
    const i = f | 0;
    return tab[i] + (tab[i + 1] - tab[i]) * (f - i);
  }

  // Centres and enclosed-mass tables of both components, for this step.
  private sgTables() {
    const B = SG_STOCK_BINS, k = B / SG_STOCK_RMAX;
    // stars: centre of mass of those near the last centre, and mean height
    {
      const cx = this.sgCx, cz = this.sgCz, lim2 = (1.5 * R_GAL) ** 2;
      let sx = 0, sy = 0, sz = 0, n = 0;
      for (const s of this.stars) {
        if (s.state === 'absorbed') continue;
        const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz;
        if (X * X + Z * Z > lim2) continue;
        sx += X; sz += Z; sy += s.body.pos[1]; n++;
      }
      if (n > 0) { this.sgCx = cx + sx / n; this.sgCz = cz + sz / n; this.sgCy = sy / n; }
    }
    // stock: centre of mass of the particles near the last centre
    const P = this.stP, N = SG_STOCK_N;
    {
      const ox = this.sgSx, oy = this.sgSy, oz = this.sgSz, lim2 = (1.5 * SG_STOCK_RT) ** 2;
      let sx = 0, sy = 0, sz = 0, n = 0;
      for (let j = 0; j < N; j++) {
        const X = P[j * 3] - ox, Y = P[j * 3 + 1] - oy, Z = P[j * 3 + 2] - oz;
        if (X * X + Y * Y + Z * Z > lim2) continue;
        sx += X; sy += Y; sz += Z; n++;
      }
      if (n > 0) { this.sgSx = ox + sx / n; this.sgSy = oy + sy / n; this.sgSz = oz + sz / n; }
    }
    // enclosed stock about the stock's centre
    const st = this.stCum; st.fill(0);
    {
      const ox = this.sgSx, oy = this.sgSy, oz = this.sgSz, m = this.stMass;
      for (let j = 0; j < N; j++) {
        const X = P[j * 3] - ox, Y = P[j * 3 + 1] - oy, Z = P[j * 3 + 2] - oz;
        const i = Math.min(B - 1, (Math.sqrt(X * X + Y * Y + Z * Z) * k) | 0);
        st[i + 1] += m;
      }
      for (let i = 1; i <= B; i++) st[i] += st[i - 1];
    }
    // enclosed baryons about the stars' centre
    const br = this.brCum; br.fill(0);
    {
      const ox = this.sgCx, oy = this.sgCy, oz = this.sgCz, m = this.sgDiskMass / N_STARS;
      for (const s of this.stars) {
        if (s.state === 'absorbed') continue;
        const X = s.body.pos[0] - ox, Y = s.body.pos[1] - oy, Z = s.body.pos[2] - oz;
        const i = Math.min(B - 1, (Math.sqrt(X * X + Y * Y + Z * Z) * k) | 0);
        br[i + 1] += m;
      }
      for (let i = 1; i <= B; i++) br[i] += br[i - 1];
    }
  }

  // Acceleration of every stock particle: its own monopole, the baryons'
  // monopole, and the softened central mass.
  private sgStockAccel() {
    const P = this.stP, A = this.stA, N = SG_STOCK_N, B = SG_STOCK_BINS, k = B / SG_STOCK_RMAX;
    const st = this.stCum, br = this.brCum, e2 = SG_STOCK_SOFT2, GMbh = G_SIM * this.sgBhMass;
    const Sx = this.sgSx, Sy = this.sgSy, Sz = this.sgSz, Cx = this.sgCx, Cy = this.sgCy, Cz = this.sgCz;
    const Bx = this.sgBx, By = this.sgBy, Bz = this.sgBz;
    for (let j = 0; j < N; j++) {
      const x = P[j * 3], y = P[j * 3 + 1], z = P[j * 3 + 2];
      let dx = x - Sx, dy = y - Sy, dz = z - Sz, r2 = dx * dx + dy * dy + dz * dz, f = Math.sqrt(r2) * k, i = f | 0;
      let M = f >= B ? st[B] : st[i] + (st[i + 1] - st[i]) * (f - i);
      let q = 1 / Math.sqrt(r2 + e2), g = G_SIM * M * q * q * q;
      let ax = -g * dx, ay = -g * dy, az = -g * dz;
      dx = x - Cx; dy = y - Cy; dz = z - Cz; r2 = dx * dx + dy * dy + dz * dz; f = Math.sqrt(r2) * k; i = f | 0;
      M = f >= B ? br[B] : br[i] + (br[i + 1] - br[i]) * (f - i);
      q = 1 / Math.sqrt(r2 + e2); g = G_SIM * M * q * q * q;
      ax -= g * dx; ay -= g * dy; az -= g * dz;
      dx = x - Bx; dy = y - By; dz = z - Bz; q = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + SG_BH_SOFT2); g = GMbh * q * q * q;
      A[j * 3] = ax - g * dx; A[j * 3 + 1] = ay - g * dy; A[j * 3 + 2] = az - g * dz;
    }
  }

  // ---------------------------- Contact selection ----------------------------
  // Paper App. O.3, "Selection of the stock equilibrium", ported from the
  // paper's own reference run (descent3.py, Bose functional). Gravity alone
  // does not know about the response law; this is what steers the stock onto
  // it and back onto it after a disturbance.
  //
  //   Occupation    n = g_s / g_b on spherical shells; the law is n* = 1/(e^x − 1),
  //                 x = √(g_b / a₀).
  //   Mismatch      ψ(r), with dψ/dr = g_b n*(1 + n*) [ln(1 + 1/n) − x], ψ(R_out) = 0:
  //                 the functional derivative of the cells' Bose free energy.
  //   Proposals     each stock particle, SG_CONTACT_K times per local orbital
  //                 period, with its nearest neighbour: an impulse along their
  //                 separation, equal and opposite, so momentum and angular
  //                 momentum are conserved exactly.
  //   Acceptance    only if the two orbits' time-averaged ψ goes down, both
  //                 stay bound, and the work register can pay the change in
  //                 kinetic energy.
  //
  // The shells are centred on the stars, since the carrier is the baryons. It
  // runs while the stock is within about a disk scale length of them, and is
  // off while the two are pulled further apart than that.
  private sgContacts(dt: number) {
    const B = SG_STOCK_BINS, dr = SG_STOCK_RMAX / B, st = this.ctSt, br = this.brCum;
    {
      // stock enclosed in shells about the stars' centre
      const P = this.stP, kk = B / SG_STOCK_RMAX, cx = this.sgCx, cy = this.sgCy, cz = this.sgCz, m = this.stMass;
      st.fill(0);
      for (let j = 0; j < SG_STOCK_N; j++) {
        const X = P[j * 3] - cx, Y = P[j * 3 + 1] - cy, Z = P[j * 3 + 2] - cz;
        st[Math.min(B - 1, (Math.sqrt(X * X + Y * Y + Z * Z) * kk) | 0) + 1] += m;
      }
      for (let i = 1; i <= B; i++) st[i] += st[i - 1];
    }
    const gb = this.ctGb, gt = this.ctG, Phi = this.ctPhi, psi = this.ctPsi, dps = this.ctDpsi;
    const a0 = this.a0Eff, Mbh = this.sgBhMass;
    for (let k = 1; k <= B; k++) {
      const r = k * dr, r2 = r * r;
      const b = G_SIM * (br[k] + Mbh * r2 * r / Math.pow(r2 + SG_BH_SOFT2, 1.5)) / r2, s = G_SIM * st[k] / r2;
      gb[k] = b; gt[k] = b + s;
      const x = Math.sqrt(b / a0), ns = 1 / Math.expm1(x), n = Math.max(s / Math.max(b, 1e-30), 1e-12);
      dps[k] = b * ns * (1 + ns) * (Math.log1p(1 / n) - x);
    }
    gb[0] = gb[1]; gt[0] = 0; dps[0] = dps[1];
    Phi[B] = -G_SIM * (br[B] + Mbh + st[B]) / SG_STOCK_RMAX; psi[B] = 0;
    for (let k = B - 1; k >= 0; k--) {
      Phi[k] = Phi[k + 1] - 0.5 * (gt[k] + gt[k + 1]) * dr;
      psi[k] = psi[k + 1] - 0.5 * (dps[k] + dps[k + 1]) * dr;
    }
    // ψ averaged over the orbit of energy E and angular momentum L: the time
    // spent at radius r is ∝ 1/v_r. A near-circular orbit that fits between
    // two grid nodes takes ψ at its own radius.
    const vr2Floor = 1e-6;
    const orbitAvg = (E: number, L2: number, rHere: number): number => {
      let num = 0, den = 0;
      for (let k = 1; k < B; k++) {
        const r = k * dr, v2 = 2 * (E - Phi[k]) - L2 / (r * r);
        if (v2 > 0) { const w = 1 / Math.sqrt(v2 + vr2Floor); num += psi[k] * w; den += w; }
      }
      if (den > 0) return num / den;
      const f = Math.min(B - 1e-6, rHere / dr), k = f | 0;
      return psi[k] + (psi[k + 1] - psi[k]) * (f - k);
    };
    const phiAt = (r: number) => { const f = r / dr; if (f >= B) return Phi[B] * SG_STOCK_RMAX / r; const k = f | 0; return Phi[k] + (Phi[k + 1] - Phi[k]) * (f - k); };
    const gAt = (r: number) => { const f = r / dr; if (f >= B) return gt[B] * (SG_STOCK_RMAX / r) ** 2; const k = f | 0; return gt[k] + (gt[k + 1] - gt[k]) * (f - k); };

    const P = this.stP, V = this.stV, N = SG_STOCK_N, m = this.stMass;
    const Sx = this.sgCx, Sy = this.sgCy, Sz = this.sgCz;        // shell centre: the stars
    const rate = SG_CONTACT_K * dt / (2 * Math.PI), vMin = this.vFlat / DISK_SPEED_KMS;   // 1 km/s in sim units
    for (let i = 0; i < N; i++) {
      const xi = P[i * 3] - Sx, yi = P[i * 3 + 1] - Sy, zi = P[i * 3 + 2] - Sz, ri = Math.sqrt(xi * xi + yi * yi + zi * zi);
      if (ri < 1e-3 || ri >= SG_STOCK_RMAX) continue;
      // SG_CONTACT_K proposals per local orbital period, Ω = √(g/r)
      if (Math.random() >= rate * Math.sqrt(gAt(ri) / ri)) continue;
      // nearest neighbour
      let j = -1, best = Infinity;
      for (let q = 0; q < N; q++) {
        if (q === i) continue;
        const ax = P[q * 3] - P[i * 3], ay = P[q * 3 + 1] - P[i * 3 + 1], az = P[q * 3 + 2] - P[i * 3 + 2], d2 = ax * ax + ay * ay + az * az;
        if (d2 < best) { best = d2; j = q; }
      }
      if (j < 0 || best <= 0) continue;
      const d = Math.sqrt(best);
      const nx = (P[i * 3] - P[j * 3]) / d, ny = (P[i * 3 + 1] - P[j * 3 + 1]) / d, nz = (P[i * 3 + 2] - P[j * 3 + 2]) / d;
      const ux = V[i * 3] - V[j * 3], uy = V[i * 3 + 1] - V[j * 3 + 1], uz = V[i * 3 + 2] - V[j * 3 + 2];
      const w = ux * nx + uy * ny + uz * nz;
      const dw = this.sgGauss() * (0.3 * Math.sqrt(ux * ux + uy * uy + uz * uz) + vMin);
      const dK = 0.25 * m * ((w + dw) * (w + dw) - w * w);
      if (dK > this.ctRegister) continue;                    // the register cannot pay
      const xj = P[j * 3] - Sx, yj = P[j * 3 + 1] - Sy, zj = P[j * 3 + 2] - Sz, rj = Math.sqrt(xj * xj + yj * yj + zj * zj);
      const vi0 = V[i * 3], vi1 = V[i * 3 + 1], vi2 = V[i * 3 + 2], vj0 = V[j * 3], vj1 = V[j * 3 + 1], vj2 = V[j * 3 + 2];
      const wi0 = vi0 + 0.5 * dw * nx, wi1 = vi1 + 0.5 * dw * ny, wi2 = vi2 + 0.5 * dw * nz;
      const wj0 = vj0 - 0.5 * dw * nx, wj1 = vj1 - 0.5 * dw * ny, wj2 = vj2 - 0.5 * dw * nz;
      const pi = phiAt(ri), pj = phiAt(rj);
      const L2 = (x: number, y: number, z: number, a: number, b: number, c: number) => { const lx = y * c - z * b, ly = z * a - x * c, lz = x * b - y * a; return lx * lx + ly * ly + lz * lz; };
      const Ei2 = 0.5 * (wi0 * wi0 + wi1 * wi1 + wi2 * wi2) + pi, Ej2 = 0.5 * (wj0 * wj0 + wj1 * wj1 + wj2 * wj2) + pj;
      if (Ei2 >= 0 || Ej2 >= 0) continue;                    // would unbind one of them
      const Ei = 0.5 * (vi0 * vi0 + vi1 * vi1 + vi2 * vi2) + pi, Ej = 0.5 * (vj0 * vj0 + vj1 * vj1 + vj2 * vj2) + pj;
      const before = orbitAvg(Ei, L2(xi, yi, zi, vi0, vi1, vi2), ri) + orbitAvg(Ej, L2(xj, yj, zj, vj0, vj1, vj2), rj);
      const after = orbitAvg(Ei2, L2(xi, yi, zi, wi0, wi1, wi2), ri) + orbitAvg(Ej2, L2(xj, yj, zj, wj0, wj1, wj2), rj);
      if (!(after < before)) continue;                       // does not lower the mismatch
      V[i * 3] = wi0; V[i * 3 + 1] = wi1; V[i * 3 + 2] = wi2;
      V[j * 3] = wj0; V[j * 3 + 1] = wj1; V[j * 3 + 2] = wj2;
      this.ctRegister -= dK; this.ctAccepted++;
    }
  }

  // Total acceleration per star. This is the hot loop, so everything is
  // inlined with no per-star allocation.
  //
  //   In the plane   mesh field of the stars (sampled about their centre),
  //                  the softened central mass at (bx, by, bz), the analytic
  //                  enclosed-mass pull near the mesh edge.
  //   Stock          monopole of the live stock about its own centre, in 3D.
  //                  This is the whole of the response (see above).
  //   Vertical       the stellar sheet pulls toward its LOCAL mid-plane with
  //                  2πGΣ·tanh(y/z₀) (isothermal sheet), plus the vertical
  //                  parts of the central mass and of the stock.
  private sgComputeAccel(bx: number, bz: number, by: number) {
    const cx = this.sgCx, cy = this.sgCy, cz = this.sgCz;
    this.sgField(cx, cz);
    this.sgBx = bx; this.sgBy = by; this.sgBz = bz;
    const stars = this.stars, N = SG_GN, span = this.sgSpan(), inv = 1 / this.sgCell();
    const ox = cx - span, oz = cz - span, Fx = this.sgFx, Fz = this.sgFz, dens = this.sgDens, midH = this.sgMid;
    const w0 = 0.78 * span, GMbh = G_SIM * this.sgBhMass, Rd = this.sgRd, Md = this.sgDiskMass, Mbh = this.sgBhMass;
    const ax = this.sgAx, az = this.sgAz, ay = this.sgAy, top = N - 1;
    const sheet = 2 * Math.PI * G_SIM * inv * inv, invZ0 = 1 / SG_Z0;
    const st = this.stCum, B = SG_STOCK_BINS, kS = B / SG_STOCK_RMAX, e2 = SG_STOCK_SOFT2;
    const Sx = this.sgSx, Sy = this.sgSy, Sz = this.sgSz;
    const sigStar = this.sgSigStar, offPlane = this.sgOff, thkStar = this.sgThkStar, thickG = this.sgThick; let sigMax = 0;
    for (let i = 0; i < stars.length; i++) {
      const s = stars[i];
      if (s.state === 'absorbed') { ax[i] = 0; az[i] = 0; ay[i] = 0; continue; }
      const p = s.body.pos, X = p[0] - cx, Z = p[2] - cz, yc = p[1] - cy;
      // mesh field where the star is (clamped at the grid edge)
      const fx = (p[0] - ox) * inv, fz = (p[2] - oz) * inv;
      const i0 = Math.floor(fx), j0 = Math.floor(fz), tx = fx - i0, tz = fz - j0;
      const ia = i0 < 0 ? 0 : i0 > top ? top : i0, ib = i0 + 1 < 0 ? 0 : i0 + 1 > top ? top : i0 + 1;
      const ja = (j0 < 0 ? 0 : j0 > top ? top : j0) * N, jb = (j0 + 1 < 0 ? 0 : j0 + 1 > top ? top : j0 + 1) * N;
      const w00 = (1 - tx) * (1 - tz), w10 = tx * (1 - tz), w01 = (1 - tx) * tz, w11 = tx * tz;
      let gx = Fx[ja + ia] * w00 + Fx[ja + ib] * w10 + Fx[jb + ia] * w01 + Fx[jb + ib] * w11;
      let gz = Fz[ja + ia] * w00 + Fz[ja + ib] * w10 + Fz[jb + ia] * w01 + Fz[jb + ib] * w11;
      // surface density of the sheet under the star, and the height of its
      // local mid-plane (zero off the grid)
      const inGrid = i0 >= 0 && i0 < top && j0 >= 0 && j0 < top;
      const sig = inGrid ? dens[ja + ia] * w00 + dens[ja + ib] * w10 + dens[jb + ia] * w01 + dens[jb + ib] * w11 : 0;
      const ym = inGrid ? midH[ja + ia] * w00 + midH[ja + ib] * w10 + midH[jb + ia] * w01 + midH[jb + ib] * w11 : 0;
      sigStar[i] = sig; if (sig > sigMax) sigMax = sig;
      offPlane[i] = yc - ym;
      thkStar[i] = inGrid ? thickG[ja + ia] * w00 + thickG[ja + ib] * w10 + thickG[jb + ia] * w01 + thickG[jb + ib] * w11 : 0;
      // softened central mass
      const BX = p[0] - bx, BZ = p[2] - bz, BY = p[1] - by;
      const q = 1 / Math.sqrt(BX * BX + BZ * BZ + BY * BY + SG_BH_SOFT2), fb = GMbh * q * q * q;
      gx -= fb * BX; gz -= fb * BZ;
      let gy = -sheet * sig * Math.tanh((yc - ym) * invZ0) - fb * BY;
      const r = Math.sqrt(X * X + Z * Z) + 1e-6;
      if (r > w0) {                       // analytic enclosed-mass pull near and beyond the mesh edge
        const x1 = r / Rd, gFar = G_SIM * (Mbh + Md * (1 - (1 + x1) * Math.exp(-x1))) / (r * r);
        const w = Math.min(1, (r - w0) / (span - w0));
        gx = (1 - w) * gx - w * gFar * X / r;
        gz = (1 - w) * gz - w * gFar * Z / r;
        gy -= w * gFar / r * yc;          // out there the galaxy pulls as a whole, tilted toward the plane
      }
      // the stock
      const dx = p[0] - Sx, dy = p[1] - Sy, dz = p[2] - Sz, r2 = dx * dx + dy * dy + dz * dz;
      const f = Math.sqrt(r2) * kS, k0 = f | 0;
      const M = f >= B ? st[B] : st[k0] + (st[k0 + 1] - st[k0]) * (f - k0);
      const qs = 1 / Math.sqrt(r2 + e2), gs = G_SIM * M * qs * qs * qs;
      ax[i] = gx - gs * dx; az[i] = gz - gs * dz; ay[i] = gy - gs * dy;
    }
    this.sgSigMax = sigMax;
  }

  // Field felt by a body that is not a star (the black holes), built the same
  // way: baryons' mesh field, central mass, stock, and the sheet's vertical pull.
  private sgTestAccel(x: number, yy: number, z: number, withCentral = true): [number, number, number] {
    const cx = this.sgCx, cz = this.sgCz;
    let [gx, gz] = this.sgNewton(x, z, cx, cz, this.sgBx, this.sgBz, withCentral);
    // surface density under the body (zero off the grid)
    const N = SG_GN, inv = 1 / this.sgCell(), span = this.sgSpan();
    const fx = (x - cx + span) * inv, fz = (z - cz + span) * inv, i0 = Math.floor(fx), j0 = Math.floor(fz), tx = fx - i0, tz = fz - j0;
    const d = this.sgDens, o = j0 * N + i0;
    const inGrid = i0 >= 0 && i0 < N - 1 && j0 >= 0 && j0 < N - 1, mh = this.sgMid;
    const sig = inGrid ? (d[o] * (1 - tx) + d[o + 1] * tx) * (1 - tz) + (d[o + N] * (1 - tx) + d[o + N + 1] * tx) * tz : 0;
    const ym = inGrid ? (mh[o] * (1 - tx) + mh[o + 1] * tx) * (1 - tz) + (mh[o + N] * (1 - tx) + mh[o + N + 1] * tx) * tz : 0;
    let gy = -2 * Math.PI * G_SIM * inv * inv * sig * Math.tanh((yy - this.sgCy - ym) / SG_Z0);
    if (withCentral) {
      const BX = x - this.sgBx, BY = yy - this.sgBy, BZ = z - this.sgBz;
      const q = 1 / Math.sqrt(BX * BX + BY * BY + BZ * BZ + SG_BH_SOFT2);
      gy -= G_SIM * this.sgBhMass * q * q * q * BY;
    }
    const dx = x - this.sgSx, dy = yy - this.sgSy, dz = z - this.sgSz, r2 = dx * dx + dy * dy + dz * dz;
    const qs = 1 / Math.sqrt(r2 + SG_STOCK_SOFT2), gs = G_SIM * this.stEnclosed(this.stCum, Math.sqrt(r2)) * qs * qs * qs;
    return [gx - gs * dx, gy - gs * dy, gz - gs * dz];
  }

  // (Re)seed the galaxy in equilibrium about (cx, cy, cz): a warm, Q-stable
  // exponential disk of stars, and the stock at the response law around it.
  private sgInit(cx: number, cy: number, cz: number) {
    const Q = this.sgQv;
    this.a0Seed = this.a0Eff;
    if (!this.sgKhatRe) this.sgBuildKernel();
    for (const s of this.stars) {
      // Sample p(r) ∝ r·e^(−r/Rd) — the TRUE 2D exponential disk. (The old
      // −Rd·ln(u) missed the area factor r and packed ~28% of all stars
      // inside r<2 — 4× the physical share — which was the "everything
      // clusters on the BH" pile-up. Gamma(2,Rd): −Rd·ln(u₁u₂).)
      let r: number; do { r = -this.sgRd * Math.log((Math.random() + 1e-12) * (Math.random() + 1e-12)); } while (r > R_GAL || r < 0.4);
      const th = Math.random() * Math.PI * 2;
      s.body.pos[0] = cx + r * Math.cos(th);
      s.body.pos[2] = cz + r * Math.sin(th);
      // Height from the isothermal sheet's own profile, ρ ∝ sech²(y/z₀).
      const u = Math.min(0.9995, Math.max(0.0005, Math.random()));
      s.body.pos[1] = cy + SG_Z0 * Math.atanh(2 * u - 1);
      if (s.state === 'absorbed') s.state = 'main';
    }
    this.sgCx = cx; this.sgCy = cy; this.sgCz = cz;
    this.sgBx = cx; this.sgBy = cy; this.sgBz = cz;
    this.sgSx = cx; this.sgSy = cy; this.sgSz = cz;
    this.sgField(cx, cz);

    // Azimuthally averaged radial baryonic pull g_b(r) in the plane, from the
    // actual mesh field of these stars.
    const NB = 48, gb = new Float64Array(NB), cnt = new Float64Array(NB);
    for (const s of this.stars) {
      const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz, r = Math.hypot(X, Z);
      const [gx, gz] = this.sgNewton(s.body.pos[0], s.body.pos[2], cx, cz);
      const bn = Math.min(NB - 1, (r / R_GAL * NB) | 0);
      gb[bn] += -(gx * X + gz * Z) / Math.max(r, 1e-3); cnt[bn]++;
    }
    for (let bn = 0; bn < NB; bn++) gb[bn] = cnt[bn] > 0 ? Math.max(gb[bn] / cnt[bn], 0) : (bn > 0 ? gb[bn - 1] : 0);
    for (let p = 0; p < 2; p++) { const t = gb.slice(); for (let bn = 1; bn < NB - 1; bn++) gb[bn] = (t[bn - 1] + t[bn] + t[bn + 1]) / 3; }
    const farMass = (r: number) => this.sgBhMass + this.sgDiskMass * (1 - (1 + r / this.sgRd) * Math.exp(-r / this.sgRd));
    const rLast = R_GAL * (NB - 0.5) / NB, farScale = gb[NB - 1] / (G_SIM * farMass(rLast) / (rLast * rLast));
    // g_b at any radius: the binned field inside the disk. Outside it, the
    // enclosed-mass pull, matched at the last bin; the disk's excess over a
    // point mass there is a quadrupole and fades as (R/r)².
    const gbAt = (r: number) => {
      if (r >= rLast) return (1 + (farScale - 1) * (rLast / r) ** 2) * G_SIM * farMass(r) / (r * r);
      const f = r / R_GAL * NB - 0.5;
      if (f <= 0) return gb[0] * Math.max(r, 0) / (0.5 * R_GAL / NB);   // rises from zero at the centre
      const i = f | 0;
      return gb[i] + (gb[Math.min(NB - 1, i + 1)] - gb[i]) * (f - i);
    };

    // The stock's equilibrium: enclosed stock M_R(<r) = r² n* g_b / G with
    // n* = ν − 1 = 1/(e^{√(g_b/a₀)} − 1). Enclosed mass cannot decrease
    // outward (O.3's positivity projection, here a running maximum). It is
    // followed out to SG_STOCK_RT; by the shell theorem the stock beyond does
    // not pull on anything inside.
    const B = SG_STOCK_BINS, dr = SG_STOCK_RMAX / B, a0 = this.a0Eff;
    const MR = new Float64Array(B + 1), gT = new Float64Array(B + 1);
    const soft = (M: number, r: number) => G_SIM * M * r / Math.pow(r * r + SG_STOCK_SOFT2, 1.5);
    // Past SG_STOCK_RT the followed stock is tapered off smoothly instead of
    // cut: a sharp edge has no velocity spread to hold it up, falls inward as
    // a shell and sets the whole stock pulsing.
    const taper = 0.15 * SG_STOCK_RT;
    let slopeT = 0;
    for (let i = 1; i <= B; i++) {
      const r = i * dr;
      if (r <= SG_STOCK_RT) {
        const g = gbAt(r);
        MR[i] = Math.max(MR[i - 1], r * r * (nuRAR(g / a0) - 1) * g / G_SIM);
        slopeT = (MR[i] - MR[Math.max(0, i - 4)]) / (Math.min(i, 4) * dr);
      } else {
        MR[i] = MR[i - 1] + slopeT * Math.exp(-(r - SG_STOCK_RT) / taper) * dr;
      }
    }
    // Total pull on a stock particle, as sgStockAccel applies it: the baryons
    // as a sphere (their enclosed mass) plus the stock's own.
    for (let i = 0; i <= B; i++) { const r = i * dr; gT[i] = soft(farMass(r), r) + soft(MR[i], r); }
    const Mtot = MR[B];
    this.stMass = Mtot / SG_STOCK_N;

    // Isotropic velocity dispersion that supports that stock in the total
    // potential (radial Jeans equation, integrated inward from the edge).
    const rho = new Float64Array(B), sig2 = new Float64Array(B);
    for (let i = 0; i < B; i++) { const rm = (i + 0.5) * dr; rho[i] = (MR[i + 1] - MR[i]) / (4 * Math.PI * rm * rm * dr); }
    let acc = 0;
    for (let i = B - 1; i >= 0; i--) {
      const gm = 0.5 * (gT[i] + gT[i + 1]);
      acc += 0.5 * rho[i] * gm * dr;
      sig2[i] = rho[i] > 0 ? acc / rho[i] : 0;
      acc += 0.5 * rho[i] * gm * dr;
    }
    // Draw the particles: radius from the enclosed-mass curve, random
    // direction, Gaussian velocities at the local dispersion.
    const P = this.stP, V = this.stV;
    for (let j = 0; j < SG_STOCK_N; j++) {
      const m = (j + Math.random()) / SG_STOCK_N * Mtot;
      let lo = 0, hi = B;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (MR[mid] <= m) lo = mid; else hi = mid; }
      const span = MR[lo + 1] - MR[lo], r = (lo + (span > 0 ? (m - MR[lo]) / span : Math.random())) * dr;
      const cz1 = 2 * Math.random() - 1, sn = Math.sqrt(1 - cz1 * cz1), ph = 2 * Math.PI * Math.random();
      P[j * 3] = cx + r * sn * Math.cos(ph); P[j * 3 + 1] = cy + r * cz1; P[j * 3 + 2] = cz + r * sn * Math.sin(ph);
      const sg = Math.sqrt(sig2[Math.min(B - 1, lo)]);
      V[j * 3] = sg * this.sgGauss(); V[j * 3 + 1] = sg * this.sgGauss(); V[j * 3 + 2] = sg * this.sgGauss();
    }

    // Circular speed in the plane from the total pull (baryons + stock).
    const vcb = new Float64Array(NB);
    for (let bn = 0; bn < NB; bn++) { const r = R_GAL * (bn + 0.5) / NB; vcb[bn] = Math.sqrt(Math.max(0, r * (gbAt(r) + soft(this.stEnclosed(MR, r), r)))); }
    const S0 = this.sgDiskMass / (2 * Math.PI * this.sgRd * this.sgRd);
    for (const s of this.stars) {
      const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz, r = Math.hypot(X, Z), th = Math.atan2(Z, X);
      const v = vcb[Math.min(NB - 1, (r / R_GAL * NB) | 0)], O = v / Math.max(r, 1e-3), k = Math.SQRT2 * O;
      const Sig = S0 * Math.exp(-r / this.sgRd);
      // Toomre: the disk's own gravity is Newtonian (the stock is a separate,
      // smooth component), so σ_R = Q · 3.36 G Σ / κ.
      let sR = Q * 3.36 * G_SIM * Sig / Math.max(k, 1e-3);
      // Epicyclic setup is invalid inside ~0.7 Rd (Springel/makedisk floor the
      // centre for the same reason): cap the central dispersion harder and
      // floor the mean rotation so inner stars orbit instead of raining in.
      sR = Math.min(sR, (r < 0.7 * this.sgRd ? 0.30 : 0.45) * v + 1e-6);
      const sPhi = sR * k / (2 * Math.max(O, 1e-3));
      const vm = Math.sqrt(Math.max(0.30 * v * v, v * v - sR * sR * (2 * r / this.sgRd - 0.5)));
      const g1 = this.sgGauss(), g2 = this.sgGauss(), tx = -Math.sin(th), tz = Math.cos(th);
      s.body.vel[0] = tx * vm + g1 * sR * Math.cos(th) - Math.sin(th) * g2 * sPhi;
      s.body.vel[2] = tz * vm + g1 * sR * Math.sin(th) + Math.cos(th) * g2 * sPhi;
      // Vertical dispersion that holds that profile up: σ_y² = πGΣz₀.
      s.body.vel[1] = this.sgGauss() * Math.sqrt(Math.PI * G_SIM * Sig * SG_Z0);
    }
    // The black holes are test bodies in the same field: put each small one on
    // the circular orbit at its radius, circling the way it already was.
    for (const bh of this.bhs) {
      const b = bh.body;
      if (bh.isCentral) { b.vel[0] = 0; b.vel[1] = 0; b.vel[2] = 0; continue; }
      const X = b.pos[0] - cx, Z = b.pos[2] - cz, r = Math.hypot(X, Z);
      if (r < 1e-3) continue;
      const v = vcb[Math.min(NB - 1, (r / R_GAL * NB) | 0)];
      const sgn = X * b.vel[2] - Z * b.vel[0] < 0 ? -1 : 1;
      b.vel[0] = -sgn * Z / r * v; b.vel[1] = 0; b.vel[2] = sgn * X / r * v;
    }
    this.sgTables();
    this.sgAx.fill(0); this.sgAz.fill(0); this.sgAy.fill(0);
    this.sgComputeAccel(cx, cz, cy);
    this.sgStockAccel();
    // Simulation time in years: the disk's radius and its flat rotation speed
    // are taken as Milky-Way-like, which fixes how long one time unit lasts.
    {
      const vFlat = vcb[Math.min(NB - 1, Math.round(2 * this.sgRd / R_GAL * NB))];
      this.vFlat = vFlat; this.vcTab = Float32Array.from(vcb);
      const kmPerUnit = DISK_RADIUS_KPC / R_GAL * 3.0857e16, kmsPerUnit = DISK_SPEED_KMS / Math.max(vFlat, 1e-3);
      this.myrPerUnit = kmPerUnit / kmsPerUnit / 3.156e13;
    }
    // Start with the episodes of the last 400 Myr already in place, as if the
    // galaxy had been forming stars at today's rate all along.
    this.epAge.fill(1e9); this.sfCarry = 0; this.oldLightT = -1e9;
    // Work register for the contacts: SG_CONTACT_WORK · V_f² per unit of stock
    // mass, with V_f⁴ = G M_b a₀.
    this.ctRegister = SG_CONTACT_WORK * Math.sqrt(G_SIM * (this.sgDiskMass + this.sgBhMass) * this.a0Eff) * this.stMass * SG_STOCK_N;
    this.ctAccepted = 0;
    for (let k = 0; k < 40; k++) this.sgStarFormation(10);
    let re = 0, n = 0; for (const s of this.stars) { const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz; re += X * X + Z * Z; n++; }
    this.sgInitRrms = Math.sqrt(re / Math.max(n, 1));
  }

  // Refresh the starlight texture: bin the stars (CIC) on the fine glow
  // grid, smooth with two separable [1 2 1] passes (visual only — forces are
  // untouched), then tone-map into bytes. ~50k ops per frame.
  // Every parcel holds the same mix of older stars: everything formed more
  // than EPISODE_GYR ago, weighted by the star-formation history. (Formation
  // since then is carried by the episodes, so nothing is counted twice.)
  // Needed by the glow AND by the brightness of young clusters, so it is kept
  // up to date whether or not the glow is being drawn.
  private refreshOldLight() {
    const tG = this.tNow;
    if (Math.abs(tG - this.oldLightT) <= 0.02) return;       // changes slowly: refresh every 20 Myr
    const pop = this.pop, old = this.oldLight;
    old[0] = 0; old[1] = 0; old[2] = 0;
    for (let a = EPISODE_GYR + 0.05; a < tG; a += 0.1) {
      const f = Math.min(pop.n - 1.001, Math.max(0, (Math.log10(a) - pop.log0) / pop.step)), k = f | 0, t = f - k;
      const L = (pop.L[k] + (pop.L[k + 1] - pop.L[k]) * t) * 0.1 * sfhRate(tG - a);
      old[0] += L * (pop.rgb[k * 3] + (pop.rgb[k * 3 + 3] - pop.rgb[k * 3]) * t);
      old[1] += L * (pop.rgb[k * 3 + 1] + (pop.rgb[k * 3 + 4] - pop.rgb[k * 3 + 1]) * t);
      old[2] += L * (pop.rgb[k * 3 + 2] + (pop.rgb[k * 3 + 5] - pop.rgb[k * 3 + 2]) * t);
    }
    this.oldLightT = tG;
  }

  // Reference brightness for exposure: a parcel's light from its older stars,
  // but never less than half that of a 9 Gyr population. Early on there are
  // no older stars yet, and dividing by their (zero) light made every young
  // cluster and the whole glow blow out to white.
  private oldRef(): number {
    const pop = this.pop, f = Math.min(pop.n - 1.001, (Math.log10(9) - pop.log0) / pop.step), k = f | 0;
    const floor = 0.5 * (pop.L[k] + (pop.L[k + 1] - pop.L[k]) * (f - k));
    return Math.max(this.oldLight[0], this.oldLight[1], this.oldLight[2], floor);
  }

  private sgRefreshGlow(cx: number, cz: number) {
    const N = GLOW_N, span = this.sgSpan(), inv = N / (2 * span);
    const ox = cx - span, oz = cz - span;
    const src = this.sgGlowDens, tmp = this.sgGlowBlur, out = this.sgGlowBytes;
    // Each parcel's light: its old population at its cosmic age, plus, if it
    // had a star-formation episode, that young population at the episode's age.
    const pop = this.pop, tG = this.tNow, old = this.oldLight, ep = this.epAge, stars = this.stars;
    const popAt = (ageGyr: number, scale: number, o: Float32Array | number[], at: number) => {
      const f = Math.min(pop.n - 1.001, Math.max(0, (Math.log10(Math.max(ageGyr, 1e-3)) - pop.log0) / pop.step));
      const k = f | 0, t = f - k, L = (pop.L[k] + (pop.L[k + 1] - pop.L[k]) * t) * scale;
      o[at] += L * (pop.rgb[k * 3] + (pop.rgb[k * 3 + 3] - pop.rgb[k * 3]) * t);
      o[at + 1] += L * (pop.rgb[k * 3 + 1] + (pop.rgb[k * 3 + 4] - pop.rgb[k * 3 + 1]) * t);
      o[at + 2] += L * (pop.rgb[k * 3 + 2] + (pop.rgb[k * 3 + 5] - pop.rgb[k * 3 + 2]) * t);
    };
    this.refreshOldLight();
    // The diffuse light of each parcel: its old population, plus the share of
    // a recent episode's light that has already dispersed. A new cluster is
    // compact and is drawn as a point (see update); over CLUSTER_MYR it
    // spreads out and its light moves from the point into this glow. By then
    // its stars have drifted apart by kiloparsecs (10 km/s for 300 Myr is
    // 3 kpc), so that light is laid down on a coarse grid and smoothed over a
    // few units, not left at the parcel's position.
    const Wd = GLOW_W, invW = Wd / (2 * span), wide = this.sgGlowWide, wideT = this.sgGlowWideT;
    const hz = this.hzAttr.array as Float32Array;
    src.fill(0); wide.fill(0);
    const lit = [0, 0, 0];
    for (let i = 0; i < stars.length; i++) {
      const s = stars[i];
      if (s.state === 'absorbed') continue;
      const fx = (s.body.pos[0] - ox) * inv - 0.5, fz = (s.body.pos[2] - oz) * inv - 0.5;
      const i0 = Math.floor(fx), j0 = Math.floor(fz);
      if (i0 < 0 || j0 < 0 || i0 >= N - 1 || j0 >= N - 1) continue;
      // A parcel well above or below the disk is drawn where it is (the haze
      // points), so only the rest of its light goes on the sheet.
      const onSheet = 1 - hz[i];
      lit[0] = old[0] * onSheet; lit[1] = old[1] * onSheet; lit[2] = old[2] * onSheet;
      if (ep[i] < EPISODE_GYR * 1000) {
        const gx = (s.body.pos[0] - ox) * invW - 0.5, gz = (s.body.pos[2] - oz) * invW - 0.5, a0 = Math.floor(gx), b0 = Math.floor(gz);
        if (a0 >= 0 && b0 >= 0 && a0 < Wd - 1 && b0 < Wd - 1) {
          const y = [0, 0, 0];
          popAt(ep[i] / 1000, SF_BURST * Math.min(1, ep[i] / CLUSTER_MYR), y, 0);
          const ux = gx - a0, uz = gz - b0, q = (b0 * Wd + a0) * 3;
          for (let ch = 0; ch < 3; ch++) {
            wide[q + ch] += (1 - ux) * (1 - uz) * y[ch]; wide[q + 3 + ch] += ux * (1 - uz) * y[ch];
            wide[q + Wd * 3 + ch] += (1 - ux) * uz * y[ch]; wide[q + Wd * 3 + 3 + ch] += ux * uz * y[ch];
          }
        }
      }
      const tx = fx - i0, tz = fz - j0, k = (j0 * N + i0) * 3;
      const a = (1 - tx) * (1 - tz), b = tx * (1 - tz), c = (1 - tx) * tz, d = tx * tz;
      for (let ch = 0; ch < 3; ch++) {
        const v = lit[ch];
        src[k + ch] += a * v; src[k + 3 + ch] += b * v; src[k + N * 3 + ch] += c * v; src[k + N * 3 + 3 + ch] += d * v;
      }
    }
    // Lay the sheet at the stars' local mean height, so the light stays with
    // them when the disk bends. Sparse regions relax to the mean plane.
    {
      const H = GLOW_H, V = H + 1, invH = H / (2 * span), cy = this.sgCy, hy = this.sgGlowHy, hw = this.sgGlowHw;
      hy.fill(0); hw.fill(0);
      for (const s of this.stars) {
        if (s.state === 'absorbed') continue;
        const fx = (s.body.pos[0] - ox) * invH, fz = (s.body.pos[2] - oz) * invH;
        const i0 = Math.floor(fx), j0 = Math.floor(fz);
        if (i0 < 0 || j0 < 0 || i0 >= H || j0 >= H) continue;
        const tx = fx - i0, tz = fz - j0, k = j0 * V + i0, dy = s.body.pos[1] - cy;
        const a = (1 - tx) * (1 - tz), b = tx * (1 - tz), c = (1 - tx) * tz, d = tx * tz;
        hw[k] += a; hw[k + 1] += b; hw[k + V] += c; hw[k + V + 1] += d;
        hy[k] += a * dy; hy[k + 1] += b * dy; hy[k + V] += c * dy; hy[k + V + 1] += d * dy;
      }
      // The sheet stands for light from a whole column of stars, so it must be
      // smooth. Average the heights over a few cells before dividing: with a
      // single cell, one stray star above the disk drags its corner of the
      // sheet up into a spike, and the spikes flicker as stars cross cells.
      const tmp = this.sgGlowHt;
      for (const f of [hy, hw]) {
        for (let pass = 0; pass < 5; pass++) {
          for (let j = 0; j < V; j++) {
            const r = j * V;
            for (let i = 0; i < V; i++) tmp[r + i] = 0.25 * f[r + (i > 0 ? i - 1 : i)] + 0.5 * f[r + i] + 0.25 * f[r + (i < H ? i + 1 : i)];
          }
          for (let j = 0; j < V; j++) {
            const up = (j > 0 ? j - 1 : j) * V, mid = j * V, dn = (j < H ? j + 1 : j) * V;
            for (let i = 0; i < V; i++) f[mid + i] = 0.25 * tmp[up + i] + 0.5 * tmp[mid + i] + 0.25 * tmp[dn + i];
          }
        }
      }
      const pos = this.sgGlowMesh.geometry.attributes.position as THREE.BufferAttribute;
      const arr = pos.array as Float32Array;
      // Thinly populated regions relax to the mean plane, and the sheet eases
      // toward its new shape over a few refreshes instead of snapping.
      for (let q = 0; q < V * V; q++) {
        const target = hy[q] / (hw[q] + 6);                  // local z is world height
        arr[q * 3 + 2] += (target - arr[q * 3 + 2]) * 0.25;
      }
      pos.needsUpdate = true;
    }
    // Two smoothing passes ([1 2 1] each way, per colour): this light is the
    // blend of very many stars.
    for (let pass = 0; pass < 2; pass++) {
      const W = N * 3;
      for (let j = 0; j < N; j++) {
        const r = j * W;
        for (let i = 0; i < N; i++) {
          const l = (i > 0 ? i - 1 : i) * 3, c = i * 3, rr = (i < N - 1 ? i + 1 : i) * 3;
          for (let ch = 0; ch < 3; ch++) tmp[r + c + ch] = 0.25 * src[r + l + ch] + 0.5 * src[r + c + ch] + 0.25 * src[r + rr + ch];
        }
      }
      for (let j = 0; j < N; j++) {
        const up = (j > 0 ? j - 1 : j) * W, mid = j * W, dn = (j < N - 1 ? j + 1 : j) * W;
        for (let q = 0; q < W; q++) src[mid + q] = 0.25 * tmp[up + q] + 0.5 * tmp[mid + q] + 0.25 * tmp[dn + q];
      }
    }
    // Smooth the spread-out light on its coarse grid and add it in. A fine
    // cell covers 1/16 of a coarse one.
    for (let pass = 0; pass < 2; pass++) {
      const W = Wd * 3;
      for (let j = 0; j < Wd; j++) {
        const r = j * W;
        for (let i = 0; i < Wd; i++) {
          const l = (i > 0 ? i - 1 : i) * 3, c = i * 3, rr = (i < Wd - 1 ? i + 1 : i) * 3;
          for (let ch = 0; ch < 3; ch++) wideT[r + c + ch] = 0.25 * wide[r + l + ch] + 0.5 * wide[r + c + ch] + 0.25 * wide[r + rr + ch];
        }
      }
      for (let j = 0; j < Wd; j++) {
        const up = (j > 0 ? j - 1 : j) * W, mid = j * W, dn = (j < Wd - 1 ? j + 1 : j) * W;
        for (let q = 0; q < W; q++) wide[mid + q] = 0.25 * wideT[up + q] + 0.5 * wideT[mid + q] + 0.25 * wideT[dn + q];
      }
    }
    {
      const ratio = N / Wd, share = 1 / (ratio * ratio), top = Wd - 1;
      for (let j = 0; j < N; j++) {
        const fz = (j + 0.5) / ratio - 0.5, j0 = Math.max(0, Math.min(top - 1, Math.floor(fz))), tz = Math.min(1, Math.max(0, fz - j0));
        for (let i = 0; i < N; i++) {
          const fx = (i + 0.5) / ratio - 0.5, i0 = Math.max(0, Math.min(top - 1, Math.floor(fx))), tx = Math.min(1, Math.max(0, fx - i0));
          const q = (j0 * Wd + i0) * 3, o = (j * N + i) * 3;
          for (let ch = 0; ch < 3; ch++) {
            src[o + ch] += share * ((wide[q + ch] * (1 - tx) + wide[q + 3 + ch] * tx) * (1 - tz) + (wide[q + Wd * 3 + ch] * (1 - tx) + wide[q + Wd * 3 + 3 + ch] * tx) * tz);
          }
        }
      }
    }
    // Exposure. Set so a patch of old disk looks as it did when the glow was
    // drawn from star counts; young populations then stand out by the amount
    // their light really exceeds it. The curve saturates like film.
    const oldRef = this.oldRef();
    const k = 0.10 * (16000 / N_STARS) / oldRef;
    for (let q = 0; q < N * N; q++) {
      // Compress the brightest channel and scale the others with it, so a
      // bright patch keeps its colour instead of washing out to white.
      const r = src[q * 3], g = src[q * 3 + 1], b = src[q * 3 + 2], m = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const sc = m > 0 ? 255 * (1 - Math.exp(-k * m)) / m : 0;
      out[q * 4] = (r * sc) | 0; out[q * 4 + 1] = (g * sc) | 0; out[q * 4 + 2] = (b * sc) | 0; out[q * 4 + 3] = 255;
    }
    this.sgGlowTex.needsUpdate = true;
  }

  // Star-formation episodes for this step. The number is set by the star-
  // formation history at the current epoch; where they fire follows the
  // Kennicutt–Schmidt law. A parcel's rate is ∝ Σ^(n−1), so the rate per
  // area is ∝ Σ^n. Ages are counted on the galaxy's own dynamical clock.
  private sgStarFormation(dtMyr: number) {
    const ep = this.epAge, n = this.stars.length;
    for (let i = 0; i < n; i++) ep[i] += dtMyr;
    const perMyr = N_STARS * sfhRate(this.tNow) / 1000 / SF_BURST;
    this.sfCarry += perMyr * dtMyr;
    let count = Math.floor(this.sfCarry); this.sfCarry -= count;
    // Collapse threshold on the total surface density (mass per mesh cell):
    // Σ > α κ c_s / (3.36 G f_gas), with κ = √2 v_c / R for the local rotation.
    const cell = this.sgCell(), fGas = Math.max(sfhUnformed(this.tNow), 1e-3);
    const thr = SF_ALPHA * Math.SQRT2 * (SF_SOUND_KMS / DISK_SPEED_KMS * this.vFlat) / (3.36 * G_SIM * fGas) * cell * cell;
    const vc = this.vcTab, NB = vc.length, cx = this.sgCx, cz = this.sgCz;
    const wMax = Math.pow(Math.max(this.sgSigMax, 1e-9), SF_KS - 1);
    // The surface density used here is the mesh density smoothed over about
    // three cells (sgMidDen), so a chance pile-up of two or three particles
    // in one cell does not count as a dense region.
    const G = SG_GN, den = this.sgMidDen, invC = 1 / cell, span = this.sgSpan(), top = G - 2;
    for (; count > 0; count--) {
      for (let tries = 0; tries < 60; tries++) {
        const i = (Math.random() * n) | 0, s = this.stars[i];
        if (s.state === 'absorbed') continue;
        const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz, R = Math.hypot(X, Z) + 1e-3;
        const fx = (X + span) * invC, fz = (Z + span) * invC, i0 = Math.floor(fx), j0 = Math.floor(fz);
        if (i0 < 0 || j0 < 0 || i0 > top || j0 > top) continue;
        const tx = fx - i0, tz = fz - j0, o = j0 * G + i0;
        const sg = (den[o] * (1 - tx) + den[o + 1] * tx) * (1 - tz) + (den[o + G] * (1 - tx) + den[o + G + 1] * tx) * tz;
        if (sg < thr * vc[Math.min(NB - 1, (R / R_GAL * NB) | 0)] / R) continue;          // stable against collapse here
        if (Math.random() * wMax <= Math.pow(sg, SF_KS - 1)) { ep[i] = 0; break; }
      }
    }
  }

  // One leapfrog (KDK) step in three dimensions + health metrics. Stars, stock
  // and small black holes move by gravity alone. The central black hole is
  // kept at the stock's centre. A drag of it displaces the stock (see pick()).
  private sgUpdate(visDt: number, central: BHView | undefined) {
    const stars = this.stars, ax = this.sgAx, ay = this.sgAy, az = this.sgAz;
    const P = this.stP, V = this.stV, A = this.stA, NS = SG_STOCK_N * 3;
    const hole = central?.body;
    const dt = Math.min(Math.abs(visDt), SG_DT_MAX);
    if (dt > 1e-6) {
      const h = 0.5 * dt;
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i]; if (s.state === 'absorbed') continue;
        const v = s.body.vel, p = s.body.pos;
        v[0] += h * ax[i]; v[1] += h * ay[i]; v[2] += h * az[i];
        p[0] += dt * v[0]; p[1] += dt * v[1]; p[2] += dt * v[2];
      }
      for (let q = 0; q < NS; q++) { V[q] += h * A[q]; P[q] += dt * V[q]; }
      this.sgTables();
      // The central black hole marks the centre of the galaxy's stock, which
      // holds most of the mass: that is where a heavy body ends up, and it
      // keeps the hole a handle on the stock at all times. While the user
      // holds it, the hand holds the stock's centre there too.
      if (hole) {
        if (this.holeHeld) {
          const dx = hole.pos[0] - this.sgSx, dy = hole.pos[1] - this.sgSy, dz = hole.pos[2] - this.sgSz;
          let ux = 0, uy = 0, uz = 0;
          for (let q = 0; q < NS; q += 3) { P[q] += dx; P[q + 1] += dy; P[q + 2] += dz; ux += V[q]; uy += V[q + 1]; uz += V[q + 2]; }
          ux /= SG_STOCK_N; uy /= SG_STOCK_N; uz /= SG_STOCK_N;
          for (let q = 0; q < NS; q += 3) { V[q] -= ux; V[q + 1] -= uy; V[q + 2] -= uz; }
          this.sgSx = hole.pos[0]; this.sgSy = hole.pos[1]; this.sgSz = hole.pos[2];
        } else {
          hole.pos[0] = this.sgSx; hole.pos[1] = this.sgSy; hole.pos[2] = this.sgSz;
        }
        hole.vel[0] = 0; hole.vel[1] = 0; hole.vel[2] = 0;
        this.sgBx = hole.pos[0]; this.sgBy = hole.pos[1]; this.sgBz = hole.pos[2];
      } else {
        // no central hole: the softened central mass sits at the stars' centre
        this.sgBx = this.sgCx; this.sgBy = this.sgCy; this.sgBz = this.sgCz;
      }
      this.sgComputeAccel(this.sgBx, this.sgBz, this.sgBy);
      this.sgStockAccel();
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i]; if (s.state === 'absorbed') continue;
        const v = s.body.vel;
        v[0] += h * ax[i]; v[1] += h * ay[i]; v[2] += h * az[i];
      }
      for (let q = 0; q < NS; q++) V[q] += h * A[q];
      // Clusters age on the cosmic clock shown in the readout, so at Myr/s a
      // cluster ages one million years a second. Only when that clock runs
      // faster than the disk can be stepped do they fall back to the disk's
      // own clock.
      this.sgStarFormation(Math.min(dt * this.myrPerUnit, this.cosmicDtMyr));
      // Contact selection, while the stock is on or near the stars.
      if (!this.holeHeld && Math.hypot(this.sgSx - this.sgCx, this.sgSy - this.sgCy, this.sgSz - this.sgCz) < this.sgRd) this.sgContacts(dt);
      // Small black holes: test bodies in the same field (kick, then drift).
      for (const bh of this.bhs) {
        const b = bh.body;
        if (bh.isCentral || b.fixed) continue;
        const [gx, gy, gz] = this.sgTestAccel(b.pos[0], b.pos[1], b.pos[2]);
        b.vel[0] += dt * gx; b.vel[1] += dt * gy; b.vel[2] += dt * gz;
        b.pos[0] += dt * b.vel[0]; b.pos[1] += dt * b.vel[1]; b.pos[2] += dt * b.vel[2];
      }
      // Stay in the frame of the whole galaxy's centre of mass. The monopole
      // tables and the mesh-edge blend are not exactly momentum-conserving, and
      // the leftover would let the galaxy creep out of view over minutes. Not
      // while the stock is held: the hand is then an outside force.
      if (!this.holeHeld) {
        const ms = this.sgDiskMass / N_STARS, mr = this.stMass;
        let px = 0, py = 0, pz = 0, n = 0;
        for (const s of stars) { if (s.state === 'absorbed') continue; px += s.body.vel[0]; py += s.body.vel[1]; pz += s.body.vel[2]; n++; }
        let qx = 0, qy = 0, qz = 0;
        for (let q = 0; q < NS; q += 3) { qx += V[q]; qy += V[q + 1]; qz += V[q + 2]; }
        const m = n * ms + SG_STOCK_N * mr;
        if (m > 0) {
          const ux = (px * ms + qx * mr) / m, uy = (py * ms + qy * mr) / m, uz = (pz * ms + qz * mr) / m;
          for (const s of stars) { if (s.state === 'absorbed') continue; s.body.vel[0] -= ux; s.body.vel[1] -= uy; s.body.vel[2] -= uz; }
          for (let q = 0; q < NS; q += 3) { V[q] -= ux; V[q + 1] -= uy; V[q + 2] -= uz; }
          for (const bh of this.bhs) { if (bh.isCentral || bh.body.fixed) continue; bh.body.vel[0] -= ux; bh.body.vel[1] -= uy; bh.body.vel[2] -= uz; }
        }
      }
    }
    const cx = this.sgCx, cz = this.sgCz;
    // health metrics (trig per star — refreshed a few times a second, not every frame)
    if ((this.sgStatTick++ % 20) !== 0) return;
    let c2 = 0, s2 = 0, re = 0, n = 0, within = 0;
    for (const s of stars) {
      if (s.state === 'absorbed') continue;
      const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz, r = Math.hypot(X, Z), a = Math.atan2(Z, X);
      c2 += Math.cos(2 * a); s2 += Math.sin(2 * a); re += X * X + Z * Z; n++; if (r < R_GAL) within++;
    }
    const A2 = n > 0 ? Math.hypot(c2, s2) / n : 0;
    const rrms = Math.sqrt(re / Math.max(n, 1));
    const drift = rrms / Math.max(this.sgInitRrms, 1e-3) - 1;
    const retained = n > 0 ? within / n : 1;
    let verdict: string;
    if (retained < 0.8 || drift > 0.6) verdict = '⚠ dispersing — raise Q';
    else if (A2 > 0.12) verdict = '✓ bar/spiral';
    else if (A2 < 0.05) verdict = 'featureless — lower Q';
    else verdict = 'forming…';
    this.sgStats = { a2: A2, drift, retained, verdict };
  }

  update(ctx: RegimeContext, dt: number): void {
    // Detect first-tick or cache-restore catch-up: if cosmic time jumped
    // more than ~1 Myr since the last update we saw, suppress visuals
    // this frame so historic supernovae don't all fire at once.
    const cosmicGap = this.lastSeenCosmicT < 0
      ? Infinity
      : Math.abs(ctx.time - this.lastSeenCosmicT);
    this.silentCatchup = cosmicGap > 0.005;
    this.lastSeenCosmicT = ctx.time;
    this.tNow = ctx.time;

    // Visual integration step. Old behaviour clamped dt at 0.06 sim_sec
    // per frame, which meant any speed slider position above ~Day/s
    // saturated to the same orbital rate — Myr/s and Gyr/s looked
    // identical. visualRatePerWall maps speedExp logarithmically so
    // each chip preset produces a visibly distinct orbital advance,
    // capped at 200 sim_sec/wall_sec for stability + perf.
    const visPerWall = visualRatePerWall(ctx.rate);
    this.cosmicDtMyr = Math.abs(ctx.rate) * ctx.dtWall / 3.156e13;   // ctx.rate is seconds of cosmic time per wall second
    const visDt = visPerWall * ctx.dtWall * Math.sign(ctx.rate || 1);
    this.time += visDt;
    this.wallTime += ctx.dtWall;
    // Cosmic-time-driven assembly: the disk and stars fade up as the
    // galaxy forms. Roughly: nothing pre-first-stars (≲100 Myr), assembling
    // through 1 Gyr, fully visible by ~3 Gyr. Past that, slow brightening
    // tracks SMBH growth.
    const tG = ctx.time;          // Gyr
    // Epoch-dependent acceleration scale, a₀(z) = ε c H(z). Held at its value
    // at z = 8 before galaxies exist. It enters when the disk and its stock
    // are seeded; after a time scrub to a different epoch they are re-seeded
    // in equilibrium there.
    {
      const aNow = Math.max(scaleFactor(tG), 1 / (1 + checkpoints.Z_GALAXIES));
      const a0New = A0_SIM * hubbleRatio(aNow);
      // A frame-to-frame jump means the time slider is being dragged. The disk
      // is NOT rebuilt on every step of that drag (it used to be, which froze
      // the frame and reshuffled every star each time). It is rebuilt once,
      // shortly after the dragging stops, and only if the epoch has moved far
      // enough from the one it was seeded at to matter.
      if (this.sgActive && Math.abs(Math.log(a0New / this.a0Eff)) > 0.02) this.scrubUntil = this.wallTime + 0.4;
      this.a0Eff = a0New;
      if (this.scrubUntil > 0 && this.wallTime >= this.scrubUntil) {
        this.scrubUntil = 0;
        if (Math.abs(Math.log(a0New / this.a0Seed)) > 0.15) this.sgReseed = true;
      }
    }
    const galaxyAlpha = Math.min(1, Math.max(0, (tG - 0.1) / 2.0));
    // Bumped baseline from 0.15 — at low galaxyAlpha (early in cosmic time
    // or as a freshly-mounted regime) stars were so faint that with bloom
    // off the disk looked empty. 0.45 lets the dimmest unborn stars still
    // glint.
    // Floor at 0.62 so the surrounding star field never dims to near-nothing
    // when galaxyAlpha is low (early assembly / freshly-mounted regime).
    // The point cloud and its starlight carry the whole image.
    // Central SMBH grows with time (visualised as a slow accretion-disk
    // scale-up). Multiplier 0.85 → 1.15 from the Big Bang to today.
    const smbhGrowth = 0.85 + 0.3 * Math.min(1, tG / T_UNIV);
    // Visual-only shrink applied to every BH mesh so black holes don't swamp
    // the disk. Physics (merger reach, q-shell) derives from mass/rs, not mesh
    // scale, so this is purely cosmetic.
    const VISUAL_BH_SCALE = 0.35;
    for (const bh of this.bhs) {
      // The central hole is drawn 20 % smaller than the rest so it does not crowd the core.
      bh.mesh.scale.setScalar((bh.isCentral ? 0.8 * smbhGrowth : 1) * VISUAL_BH_SCALE);
      if (bh.isCentral && this.centralGrab) {
        // About 2 % of the view height in radius, whatever the zoom.
        this.centralGrab.scale.setScalar(0.02 * this.camera.position.distanceTo(bh.mesh.position) / bh.mesh.scale.x);
      }
    }
    for (const b of this.bhs) b.mesh.tick(this.time);

    // Black holes that come within each other's merger reach coalesce.
    for (let k = 0; k < 4 && this.mergeBHs(); k++) { /* one pair per pass */ }

    // Stars and small black holes move in one field (sgUpdate), anchored on
    // the central black hole. The disk is not carried with the hole: move it
    // and the stars fall toward the new centre.
    const centralBH = this.bhs.find(b => b.isCentral);
    {
      if (!this.sgActive || this.sgReseed) {
        // Seeded in equilibrium about the anchor.
        if (centralBH) this.sgInit(centralBH.body.pos[0], centralBH.body.pos[1], centralBH.body.pos[2]);
        else this.sgInit(this.sgBx, this.sgBy, this.sgBz);
        this.sgActive = true;
        this.sgReseed = false;
      }
      this.a0AtInit = this.a0Eff;
      this.sgUpdate(visDt, centralBH);
    }
    const cx = this.sgCx, cy = this.sgCy, cz = this.sgCz;
    // Density-glow disk: live mass field as light, on the force grid (centred
    // on the disk). Honours the starlight toggle.
    const glowOn = this.sgActive && ctx.diskOn && galaxyAlpha > 0.01;
    this.sgGlowMesh.visible = glowOn;
    this.haze.visible = glowOn;
    if (glowOn) {
      if ((this.sgGlowTick++ & 1) === 0) this.sgRefreshGlow(cx, cz);   // every other frame is plenty for unresolved light
      this.sgGlowMesh.position.set(cx, cy - 0.15, cz);
      // Unresolved starlight is strongest when the stars are too small on
      // screen to tell apart, and gives way to the stars themselves close up.
      const glowLevel = galaxyAlpha * (2.3 - 1.7 * Math.min(1, Math.max(0, ctx.zoomIntra)));
      (this.sgGlowMat.uniforms.alphaGlobal as { value: number }).value = glowLevel;
      // the off-sheet light, in the same colour and at the same level
      const o = this.oldLight, om = Math.max(o[0], o[1], o[2], 1e-9);
      (this.hazeMat.uniforms.uColor as { value: THREE.Color }).value.setRGB(o[0] / om, o[1] / om, o[2] / om);
      (this.hazeMat.uniforms.uGain as { value: number }).value = HAZE_GAIN * glowLevel;
    }
    // Push positions + lifecycle-driven colors into the point cloud.
    // Per-star: compute age, redden+brighten as we approach the lifetime,
    // then either flash (supernova → spawn a new stellar BH) or fade
    // (low-mass → white dwarf).
    const arr = this.posAttr.array as Float32Array;
    const col = this.colAttr.array as Float32Array;
    const szArr = this.szAttr.array as Float32Array;
    const allBright = ctx.allStarsOn;
    const sigStar = this.sgSigStar;
    const epAge = this.epAge, popL = this.pop.L, popRGB = this.pop.rgb, popN = this.pop.n, popLog0 = this.pop.log0, popStep = this.pop.step;
    this.refreshOldLight();
    const oldRefL = this.oldRef();
    const FLASH_DURATION = 0.0008;       // Gyr — supernova visual lasts ~1 Myr
    for (let i = 0; i < this.stars.length; i++) {
      const s = this.stars[i];
      arr[i * 3 + 0] = s.body.pos[0];
      arr[i * 3 + 1] = s.body.pos[1];
      arr[i * 3 + 2] = s.body.pos[2];

      const age = tG - s.birth;

      // --- REVERSE state transitions ---
      // If cosmic time has been scrubbed BACK past one of this star's
      // state-change thresholds, revert. Without this, dead stars stay
      // dead forever (and the white-dwarf cooling formula blows up with
      // negative sinceDeath, rendering them as giant glowing blobs).
      if ((s.state === 'dead' || s.state === 'absorbed') && tG < s.deathT) {
        s.state = (age >= s.lifetime * 0.97 && age < s.lifetime) ? 'giant' : 'main';
        s.deathT = Infinity;
        if (s.spawnedBH) {
          this.removeStellarBHFor(s);
          s.spawnedBH = false;
        }
      }
      if (s.state === 'giant' && age < s.lifetime * 0.97) {
        s.state = 'main';
      }

      // What the camera records of this star: colour (linear RGB), brightness
      // B, glow size S (world units) and spike strength. Colour, and the
      // luminosity behind B and S, are the star's; the mapping from luminosity
      // to B and S is the camera's response (STAR_GAIN etc.), since a screen
      // cannot show a ten-million-fold range of brightness directly.
      let r = s.baseColor.r, g = s.baseColor.g, b = s.baseColor.b;
      let B = s.lookB, S = s.lookS, spike = -1;
      if (age < 0) {
        // Not yet ignited: this mass is still gas. It gravitates but is dark.
        B = 0;
      } else if (s.state === 'main') {
        const frac = age / s.lifetime;
        if (frac < 0.85) {
          // Main sequence: steady luminosity and colour.
        } else if (frac < 1.0) {
          // Subgiant → red giant: the star swells, its luminosity climbs to
          // GIANT_GAIN times the main-sequence value and its surface cools.
          const x = (frac - 0.85) / 0.15, gain = Math.pow(GIANT_GAIN, x);
          B = Math.min(STAR_B_MAX, B * Math.pow(gain, STAR_B_EXP)); S = Math.min(STAR_S_MAX, S * Math.pow(gain, STAR_S_EXP));
          r += (GIANT_RGB[0] - r) * x; g += (GIANT_RGB[1] - g) * x; b += (GIANT_RGB[2] - b) * x;
          if (frac > 0.97) s.state = 'giant';
        } else {
          // Death event begins — spawn an explosion sprite
          // The death is dated when it happened, not when this galaxy was
          // first drawn: a star that died gigayears ago is a cooled remnant
          // now, not a fresh flash.
          s.state = 'dead';
          s.deathT = s.birth + s.lifetime;
          if (tG - s.deathT < FLASH_DURATION) this.spawnSNFlare(s, tG);
        }
      }
      if (s.state === 'giant') {
        // Red giant until death
        const frac = age / s.lifetime;
        B = Math.min(STAR_B_MAX, B * Math.pow(GIANT_GAIN, STAR_B_EXP)); S = Math.min(STAR_S_MAX, S * Math.pow(GIANT_GAIN, STAR_S_EXP));
        r = GIANT_RGB[0]; g = GIANT_RGB[1]; b = GIANT_RGB[2];
        if (frac > 1.0) {
          // The death is dated when it happened, not when this galaxy was
          // first drawn: a star that died gigayears ago is a cooled remnant
          // now, not a fresh flash.
          s.state = 'dead';
          s.deathT = s.birth + s.lifetime;
          if (tG - s.deathT < FLASH_DURATION) this.spawnSNFlare(s, tG);
        }
      }
      if (s.state === 'absorbed') {
        // Swallowed by a BH: a brief tidal-shred flash, then gone for good.
        // No remnant point and no spawned BH, so nothing lingers on the BH.
        const sinceEaten = tG - s.deathT;
        if (sinceEaten < FLASH_DURATION) {
          const flash = 1 - sinceEaten / FLASH_DURATION;
          r = 1.4 * flash + 0.15; g = 1.0 * flash + 0.10; b = 1.5 * flash + 0.25; B = 1; S = 0.22;
        } else {
          B = 0;
        }
      }
      if (s.state === 'dead') {
        const sinceDeath = tG - s.deathT;
        if (sinceDeath < FLASH_DURATION) {
          // Death flash: white-hot, overexposed.
          const flash = 1 - sinceDeath / FLASH_DURATION;
          if (s.mass >= SUPERNOVA_MASS) {
            r = 3 * flash + 1; g = 3 * flash + 0.6; b = 2 * flash + 0.3;
          } else {
            // Planetary-nebula style softer flare
            r = 1.6 * flash + 0.4; g = 1.4 * flash + 0.3; b = 1.0 * flash + 0.5;
          }
          B = 1; S = 0.26; spike = flash;
        } else if (s.mass >= SUPERNOVA_MASS) {
          // Massive → core-collapse BH. Spawn once, then make star invisible.
          if (!s.spawnedBH) {
            s.spawnedBH = true;
            this.spawnStellarBHFromSupernova(s);
          }
          B = 0;
        } else {
          // Low-mass → white dwarf: small, hot and blue-white, cooling and
          // fading over gigayears.
          const cooled = Math.exp(-sinceDeath * 0.6);
          r = WD_RGB[0]; g = WD_RGB[1]; b = WD_RGB[2];
          B = Math.min(0.30 * cooled, 0.16); S = STAR_S_MIN;
        }
      }
      // A parcel that formed stars recently holds a compact young cluster,
      // far brighter than any single star in it. Draw it at this point, in
      // the cluster's own colour, by how much its light exceeds the parcel's
      // old light. It fades as it ages and as it disperses into the glow.
      const epA = epAge[i];
      if (epA < CLUSTER_MYR && s.state !== 'absorbed') {
        const f = Math.min(popN - 1.001, Math.max(0, (Math.log10(Math.max(epA, 1) / 1000) - popLog0) / popStep)), k = f | 0, t = f - k;
        // (it emerges from its birth cloud over the first CLUSTER_RISE_MYR)
        const ratio = SF_BURST * (popL[k] + (popL[k + 1] - popL[k]) * t) / oldRefL * (1 - epA / CLUSTER_MYR) * Math.min(1, epA / CLUSTER_RISE_MYR);
        const Bc = Math.min(STAR_B_MAX, CLUSTER_GAIN * Math.sqrt(ratio));
        if (Bc > B) {
          B = Bc; S = Math.min(STAR_S_MAX, Math.max(S, CLUSTER_SIZE * Math.pow(Math.max(ratio, 0.05), 0.15)));
          r = popRGB[k * 3] + (popRGB[k * 3 + 3] - popRGB[k * 3]) * t;
          g = popRGB[k * 3 + 1] + (popRGB[k * 3 + 4] - popRGB[k * 3 + 1]) * t;
          b = popRGB[k * 3 + 2] + (popRGB[k * 3 + 5] - popRGB[k * 3 + 2]) * t;
        }
      }
      if (allBright && s.state !== 'absorbed' && !(s.state === 'dead' && s.mass >= SUPERNOVA_MASS)) {
        // "All stars bright": every particle of the disk as a clear point,
        // whatever its luminosity, so the motion can be followed. Colours
        // stay true; mass that has not ignited is grey.
        if (age < 0) { r = 0.42; g = 0.46; b = 0.58; }
        B = Math.max(B, 0.85); S = Math.max(S, 0.17);
      }
      // Crowded fields are exposed down a little, as a camera would be: where
      // many points overlap near the centre their light adds up to a glare.
      if (!allBright) B /= 1 + STAR_CROWD * Math.min(3, sigStar[i] / STAR_CROWD_REF);
      col[i * 3 + 0] = r * B;
      col[i * 3 + 1] = g * B;
      col[i * 3 + 2] = b * B;
      szArr[i * 2] = S;
      szArr[i * 2 + 1] = spike >= 0 ? spike : Math.min(1, Math.max(0, (B - STAR_SPIKE_FROM) / STAR_SPIKE_SPAN));
    }
    this.szAttr.needsUpdate = true;
    {
      // how far each parcel's light has left the sheet
      // Two reasons a parcel's light leaves the sheet: the parcel itself is
      // far from the mid-plane, or the disk around it has been stirred thick.
      // A thick region is not a bright thin plane with a few stars above it;
      // its light is spread through the whole layer.
      const hzA = this.hzAttr.array as Float32Array, off = this.sgOff, thk = this.sgThkStar, stars = this.stars;
      for (let i = 0; i < stars.length; i++) {
        if (stars[i].state === 'absorbed') { hzA[i] = 0; continue; }
        const o = Math.abs(off[i]);
        let a = o <= HAZE_FROM ? 0 : Math.min(1, (o - HAZE_FROM) / (HAZE_FULL - HAZE_FROM));
        const b = thk[i] <= HAZE_THICK_FROM ? 0 : Math.min(1, (thk[i] - HAZE_THICK_FROM) / (HAZE_THICK_FULL - HAZE_THICK_FROM));
        if (b > a) a = b;
        hzA[i] = a * a * (3 - 2 * a);
      }
      this.hzAttr.needsUpdate = true;
    }
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;

    // BH drag-follow + per-frame q-field uniform sync. The q-field
    // shader on each BH needs the BH's world position and the camera's
    // world position to ray-trace impact parameters each frame.
    for (const bh of this.bhs) {
      bh.mesh.position.set(bh.body.pos[0], bh.body.pos[1], bh.body.pos[2]);
      bh.mesh.syncQField(bh.mesh.position, this.camera.position);
    }
    // Compute the far-field q at each BH's location from every OTHER BH.
    // q(r) = max(0, 1 − Σ rs_j / r_ij) — paper's substrate primitive.
    // Feed it into each BH's q-shell so close BH pairs visibly drain
    // each other's photon ring (paper's N²=q lapse made visible).
    const RS_LAPSE = 0.18;        // sim units per unit mass for the lapse
    for (let i = 0; i < this.bhs.length; i++) {
      const bi = this.bhs[i];
      let drain = 0;
      for (let j = 0; j < this.bhs.length; j++) {
        if (i === j) continue;
        const bj = this.bhs[j];
        const dx = bi.body.pos[0] - bj.body.pos[0];
        const dy = bi.body.pos[1] - bj.body.pos[1];
        const dz = bi.body.pos[2] - bj.body.pos[2];
        const dist = Math.sqrt(dx*dx + dy*dy + dz*dz) + 1e-3;
        drain += RS_LAPSE * Math.sqrt(bj.mass) / dist;
      }
      bi.mesh.setLocalQ(Math.max(0.05, 1 - drain));
    }
    // Halo follows the central BH if one exists; otherwise dim halo at origin
    const central = this.bhs.find(b => b.isCentral);
    this.haloMesh.position.copy(central ? central.mesh.position : new THREE.Vector3());
    const haloPulse = 0.85 + 0.15 * Math.sin(this.wallTime * 0.9);
    (this.haloMesh.material as THREE.SpriteMaterial).opacity =
      ctx.entanglementOn ? (central ? 0.55 * haloPulse : 0.30 * haloPulse) : 0;
    // Per-BH halos: every BH gets its own entanglement signature, so
    // dragging a stellar BH carries its halo along (children inherit
    // the BH group's transform). Brightness scales with √M so the
    // SMBH dominates without drowning out the stellar remnants.
    for (let i = 0; i < this.bhs.length; i++) {
      const bh = this.bhs[i];
      const mat = bh.entHalo.material as THREE.SpriteMaterial;
      if (!ctx.entanglementOn) { mat.opacity = 0; continue; }
      // Per-BH pulse offset by index so halos breathe out of sync —
      // makes the field network read as alive, not a static wash.
      const pulse = 0.78 + 0.22 * Math.sin(this.wallTime * 1.2 + i * 0.9);
      const strength = bh.isCentral ? 0.55 : 0.35;
      mat.opacity = strength * pulse;
    }
    // Entanglement network follows the central BH (or origin if none).
    // Slow rotation to make the field feel alive — drives the visual
    // "the substrate is restructuring" intuition.
    if (central) this.entGroup.position.copy(central.mesh.position);
    else         this.entGroup.position.set(0, 0, 0);
    this.entGroup.rotation.y = this.wallTime * 0.04;
    this.entGroup.visible = ctx.entanglementOn;
    // Stock points: on with the toggle, and while the stock is being dragged
    // plus a few seconds after, so what is being moved can be seen. They then
    // fade out: the stock fills a volume several times the disk's.
    {
      if (this.holeHeld) this.stShowUntil = this.wallTime + 6;
      const want = ctx.entanglementOn || this.wallTime < this.stShowUntil ? 1 : 0;
      this.stShow += (want - this.stShow) * Math.min(1, ctx.dtWall * (want ? 4 : 0.8));
      const vis = this.sgActive && this.stShow > 0.01;
      this.stPoints.visible = vis;
      if (vis) {
        (this.stPoints.material as THREE.PointsMaterial).opacity = 0.55 * this.stShow;
        (this.stPoints.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      }
    }
    this.flMaterial.opacity = ctx.entanglementOn ? 0.55 * haloPulse : 0;

    // Telegrapher waves advance with sim-time (paper §17: D/τ₀ = c²)
    this.telegrapher.update(visDt);
    this.updateSNFlares(tG);

    // Many-Pasts ghost cloud (paper §22). Only visible when rewinding
    // and the toggle is on — drives off ctx.manyPastsOn (App already
    // requires direction=−1 to set it true).
    this.manyPasts.update(
      this.bhs.map(b => ({
        id: b.body.id,
        pos: b.mesh.position,
        scale: 1.2 + 0.7 * Math.log10(Math.max(1, b.mass / 10))
      })),
      ctx.dtWall,
      ctx.manyPastsOn
    );

    // Picker sprite — magnetic cursor that hovers onto the star
    // currently under the pointer. Fades when no fresh hover (set in
    // pick() each pointer event).
    const hoverFresh = (this.wallTime - this.hoveredAtWall) < 0.12;
    const pickerMat = this.picked.material as THREE.SpriteMaterial;
    if (hoverFresh && this.hoveredStarIdx >= 0 && this.hoveredStarIdx < this.stars.length) {
      const s = this.stars[this.hoveredStarIdx];
      this.picked.position.set(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
      pickerMat.opacity += (0.38 - pickerMat.opacity) * Math.min(1, ctx.dtWall * 12);
    } else {
      pickerMat.opacity += (0 - pickerMat.opacity) * Math.min(1, ctx.dtWall * 6);
    }

    // Focus reticle — shows whenever a star is focused (camera-ray
    // fallback OR pinned-by-click). Brighter once zoom enters the
    // second half of the band (you're about to drill in).
    const showReticle = !!ctx.focus.starId;
    if (showReticle) {
      const idx = parseInt(ctx.focus.starId!.replace('st-', ''), 10);
      const s = this.stars[idx];
      if (s) {
        this.focusReticle.visible = true;
        this.focusReticle.position.set(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
        const intraBoost = Math.min(1, Math.max(0, (ctx.zoomIntra - 0.5) * 3.0));
        // Base 0.35 visibility from click-pin + boost as you scroll in.
        (this.focusReticle.material as THREE.SpriteMaterial).opacity = 0.14 + 0.20 * intraBoost;
      } else {
        this.focusReticle.visible = false;
      }
    } else {
      this.focusReticle.visible = false;
    }
  }

  bloomStrength(_ctx: RegimeContext): number {
    // Cut from 1.05 — at galaxy scale the spiral disk + photon ring +
    // accretion disk all bloom together and washed the screen out.
    return 0.45;
  }

  // BHs that get gravitational lensing applied around them at this scale.
  // Apparent radius scales with sim mass + scene proximity, capped so a
  // close SMBH doesn't warp the whole frame.
  lensSources(): { worldPos: THREE.Vector3; radius: number }[] {
    const out: { worldPos: THREE.Vector3; radius: number }[] = [];
    const cam = this.camera.position;
    for (const bh of this.bhs) {
      const dx = bh.mesh.position.x - cam.x;
      const dy = bh.mesh.position.y - cam.y;
      const dz = bh.mesh.position.z - cam.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-3;
      // Lens NDC radius ≈ schwarzschild_visual_radius / dist, capped
      const rs = 0.0025 * Math.sqrt(bh.mass);   // visual prop. to √M
      const ndcR = Math.min(0.07, 7 * rs / dist);
      if (ndcR < 0.005) continue;        // sub-pixel — skip
      out.push({ worldPos: bh.mesh.position, radius: ndcR });
    }
    return out;
  }

  // Publish the focused star = the star nearest the camera's forward ray.
  // Index → "st-NNNN" id, stable per seed. Called every frame; committed
  // when zoom crosses into SYSTEM.
  publishFocus(): Partial<FocusState> | null {
    const camPos = this.camera.position;
    const fwd = new THREE.Vector3();
    this.camera.getWorldDirection(fwd);
    let bestI = -1;
    let bestPerp2 = Infinity;
    // Sample a stride — checking 6000 stars/frame is wasteful when we just
    // need the nearest to the camera ray; the brightest few hundred are
    // what the user can see anyway.
    const stride = 7;
    for (let i = 0; i < this.stars.length; i += stride) {
      const p = this.stars[i].body.pos;
      const dx = p[0] - camPos.x;
      const dy = p[1] - camPos.y;
      const dz = p[2] - camPos.z;
      const along = dx * fwd.x + dy * fwd.y + dz * fwd.z;
      if (along < 0.5) continue;
      const total2 = dx * dx + dy * dy + dz * dz;
      const perp2  = total2 - along * along;
      if (perp2 < bestPerp2) { bestPerp2 = perp2; bestI = i; }
    }
    if (bestI < 0) return null;
    return { starId: `st-${bestI}` };
  }

  // World position of the focused star (if any) so the App can lerp the
  // camera target toward it as the user zooms in from GALAXY → SYSTEM.
  focusedWorldPos(focus: FocusState): THREE.Vector3 | null {
    if (!focus.starId) return null;
    const idx = parseInt(focus.starId.replace('st-', ''), 10);
    const s = this.stars[idx];
    if (!s) return null;
    return new THREE.Vector3(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
  }

  pick(intersection: THREE.Intersection): DragTarget | null {
    // Stars: the user clicked a single point in the 3,500-star Points
    // cloud. Resolve via intersection.index. Stars don't physically
    // drag (perturbing one orbit at a time mid-cloud looks broken);
    // pick() returns a target so the click registers and onClickTarget
    // pins focus for drill-down into SYSTEM. Visual feedback comes
    // from the picker sprite (hover magnet) and the focus reticle
    // (after click), both updated in update().
    if (intersection.object === this.points && intersection.index !== undefined) {
      const idx = intersection.index;
      const s = this.stars[idx];
      if (!s) return null;
      // Swallowed stars are invisible and parked on the BH — a click there
      // must not pin focus on a star that no longer exists.
      if (s.state === 'absorbed') return null;
      // Stash the most-recently-hovered star index for the picker
      // sprite. Read each frame in update() so the picker tracks the
      // cursor magnetically. -1 means no current hover (decays opacity).
      this.hoveredStarIdx = idx;
      this.hoveredAtWall  = this.wallTime;
      const worldPos = new THREE.Vector3(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
      return {
        id: `st-${idx}`,
        object: this.points,
        worldPos,
        onDragMove: () => { /* stars are click-only; no orbital perturbation */ },
        onDragEnd:  () => { /* picker fades naturally when hover ends */ }
      };
    }

    // Walk up the ancestor chain — the user clicks the disk/horizon/ring
    // sub-mesh, but only the BlackHole group has the {type:'bh', index} userData.
    let obj: THREE.Object3D | null = intersection.object;
    while (obj && obj.userData?.type !== 'bh') obj = obj.parent;
    if (!obj) return null;
    const idx = obj.userData.index as number;
    const bh = this.bhs[idx];
    if (!bh) return null;
    const up = new THREE.Vector3(0, 1, 0);
    if (bh.isCentral) {
      return {
        id: bh.body.id,
        object: bh.mesh,
        worldPos: new THREE.Vector3().copy(bh.mesh.position),
        dragPlaneNormal: up,
        dragLift: true,
        onDragMove: (p, lift) => {
          // The hand moves the hole and carries the galaxy's stock with it, by
          // the same displacement. The stars are not carried. This grab is the
          // only thing done by hand: once released, stars and stock move by
          // gravity alone, and the hole stays at the stock's centre. A plain drag slides at the current height,
          // kept within reach of the force grid; with Shift it goes straight
          // up or down.
          const b = bh.body, ox = b.pos[0], oy = b.pos[1], oz = b.pos[2];
          if (lift) {
            b.pos[1] = this.sgCy + Math.max(-R_GAL, Math.min(R_GAL, p.y - this.sgCy));
          } else {
            let X = p.x - this.sgCx, Z = p.z - this.sgCz;
            const r = Math.hypot(X, Z), rMax = 1.3 * R_GAL;
            if (r > rMax) { X *= rMax / r; Z *= rMax / r; }
            b.pos[0] = this.sgCx + X; b.pos[2] = this.sgCz + Z;
          }
          const dx = b.pos[0] - ox, dy = b.pos[1] - oy, dz = b.pos[2] - oz, P = this.stP;
          for (let q = 0; q < P.length; q += 3) { P[q] += dx; P[q + 1] += dy; P[q + 2] += dz; }
          this.sgSx += dx; this.sgSy += dy; this.sgSz += dz;
          b.vel[0] = 0; b.vel[1] = 0; b.vel[2] = 0;
          this.holeHeld = true;
        },
        onDragEnd: () => {
          this.holeHeld = false;
          this.telegrapher.emit(bh.mesh.position.clone(), R_GAL * 1.6, 0.8);
        }
      };
    }
    return {
      id: bh.body.id,
      object: bh.mesh,
      worldPos: new THREE.Vector3().copy(bh.mesh.position),
      dragPlaneNormal: up,
      onDragMove: (p) => {
        bh.body.pos[0] = p.x; bh.body.pos[2] = p.z;   // stays in its plane
        bh.body.fixed = true;                         // held: the integrator leaves it alone
      },
      onDragEnd: (v) => {
        bh.body.fixed = false;
        bh.body.vel[0] = v.x; bh.body.vel[1] = 0; bh.body.vel[2] = v.z;
        this.telegrapher.emit(bh.mesh.position.clone(), R_GAL * 1.6, 0.8);
      }
    };
  }

  hoverInfo(intersection: THREE.Intersection): HoverInfo | null {
    // Star intersection — paper-physics tooltip for an individual sun.
    if (intersection.object === this.points && intersection.index !== undefined) {
      const idx = intersection.index;
      const s = this.stars[idx];
      if (!s) return null;
      if (s.state === 'absorbed') return null;
      const r = Math.hypot(s.body.pos[0], s.body.pos[1], s.body.pos[2]);
      const v = Math.hypot(s.body.vel[0], s.body.vel[1], s.body.vel[2]);
      const stateLabel = s.state === 'main'  ? 'main sequence'
                       : s.state === 'giant' ? 'red giant'
                       : 'dead';
      const spectral = s.mass > 16  ? 'O' :
                       s.mass > 2.1 ? 'B' :
                       s.mass > 1.4 ? 'A' :
                       s.mass > 1.0 ? 'F' :
                       s.mass > 0.8 ? 'G' :
                       s.mass > 0.45 ? 'K' : 'M';
      return {
        title: `Sun · ${spectral}-type · ${stateLabel}`,
        rows: [
          { k: 'M',        v: `${s.mass.toFixed(2)} M☉` },
          { k: 'L (main seq.)', v: `${s.lum < 0.01 ? s.lum.toExponential(1) : s.lum < 100 ? s.lum.toPrecision(2) : s.lum.toFixed(0)} L☉` },
          { k: 'T_eff',    v: `${Math.round(s.temp / 10) * 10} K` },
          { k: 't_MS',     v: `${s.lifetime.toExponential(2)} Gyr` },
          { k: 'r (galactic)', v: `${r.toFixed(2)} sim` },
          { k: 'v',        v: `${v.toExponential(2)} sim/s` },
          { k: 'birth',    v: `${s.birth.toFixed(3)} Gyr` },
        ],
        note: 'Click to pin focus, then scroll zoom-in to drill into this star\'s planetary system. Orbital motion follows the paper\'s response law: Newtonian near the centre, boosted toward √(a₀·g) in the outer disk.'
      };
    }

    let obj: THREE.Object3D | null = intersection.object;
    while (obj && obj.userData?.type !== 'bh') obj = obj.parent;
    if (!obj) return null;
    const idx = obj.userData.index as number;
    const bh = this.bhs[idx];
    if (!bh) return null;
    const h = hawkingSolar(bh.realMassSolar);
    const s = scrambling(bh.realMassSolar * M_SUN);
    const title = bh.isCentral
      ? 'Supermassive black hole · paper §21'
      : 'Stellar-mass black hole · paper §21';
    // Format t_scr in human-readable units depending on magnitude
    const t_scr_str =
      s.t_scr < 1     ? formatSI(s.t_scr, 's', 2)
    : s.t_scr < 3600  ? `${s.t_scr.toFixed(1)} s`
    : s.t_scr < 86400 ? `${(s.t_scr / 3600).toFixed(1)} hr`
    : s.t_scr < 3.156e7 ? `${(s.t_scr / 86400).toFixed(1)} day`
    : `${(s.t_scr / 3.156e7).toFixed(1)} yr`;
    return {
      title,
      rows: [
        { k: 'M',      v: `${bh.realMassSolar.toExponential(2)} M☉` },
        { k: 'r_s',    v: formatSI(h.rs, 'm', 2) },
        { k: 'T_H',    v: formatSI(h.T_H, 'K', 2) },
        { k: 'S_BH/k_B', v: formatSI(h.S_BH / 1.380649e-23, '', 2) },
        { k: 't_scr (Vikram)', v: t_scr_str },
        { k: 't_evap', v: `~${(h.t_evap / 3.156e16 / 1e9).toExponential(1)} Gyr` },
      ],
      note: bh.isCentral
        ? 'q(r) = 1 − 2GM/c²r → q = 0 at horizon. S_BH = A/4 from ln 2 per face. Scrambling floor t_scr ≳ βℏ/(2π)·ln(S/k_B) — Vikram, Shou, Galitski PRL 2026. It sits at the centre of the galaxy\'s stock, which holds most of the mass. Drag it to pull the stock away from the stars, then let go: stars and stock move by gravity alone until they settle. Hold Shift while dragging to lift it above or below the disk.'
        : 'Collapsed massive star. Same N² = q as the SMBH; T_H ∝ 1/M runs hotter, so t_scr ∝ M·ln M is much shorter.'
    };
  }
}
