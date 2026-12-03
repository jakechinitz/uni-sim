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
import { imfSample, mainSeqLifetime, SUPERNOVA_MASS } from '../core/StellarLifecycle';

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
const GLOW_N = 128;           // resolution of the starlight (density-glow) texture
const SG_DISK_MASS = 1500;    // disk self-gravity mass (sim units)
const SG_BH_MASS = 80;        // light central mass (bar-favoring; SG-only)
const SG_RD = 5.0;            // exponential disk scale length
const SG_EPS_CELLS = 0.3;     // softening, in grid cells
const SG_DT_MAX = 0.12;       // max integration step (Verlet stability)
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
  baseColor: THREE.Color;
  mass: number;        // M☉ — drives lifetime + death channel
  birth: number;       // cosmic time (Gyr) when this star ignites
  lifetime: number;    // Gyr — main-sequence span, t ∝ M^−2.5
  state: 'main' | 'giant' | 'dead' | 'absorbed';
  deathT: number;      // cosmic Gyr when it died/was eaten (Infinity if alive)
  spawnedBH: boolean;  // true once we've added a stellar BH from a supernova
  yOff: number;        // vertical disk offset (held constant)
}


export class GalaxyRegime extends Regime {
  private stars: Star[] = [];
  private starGeom: THREE.BufferGeometry;
  private starMaterial: THREE.PointsMaterial;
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
  // Disk centre: where the force grid, the response director and the far-field
  // blend are centred. It follows the stars' centre of mass, not the black
  // hole, so the hole can be moved through the disk.
  private sgCx = 0; private sgCy = 0; private sgCz = 0;
  // The central black hole as a body in the disk's field (in-plane).
  private sgBhVx = 0; private sgBhVy = 0; private sgBhVz = 0;
  private sgBhAx = 0; private sgBhAy = 0; private sgBhAz = 0;
  private sgBhH = 0;                    // its height above the disk plane at the last force solve
  private centralHeld = false;          // true while the user is dragging it
  private sgBx = 0; private sgBz = 0;   // where the central mass was at the last force solve
  private sgKhatRe: Float64Array | null = null;
  private sgKhatIm: Float64Array | null = null;
  private sgFft = new FFT2D(SG_PAD);
  private sgFftRe = new Float64Array(SG_PAD * SG_PAD);
  private sgFftIm = new Float64Array(SG_PAD * SG_PAD);
  private sgDens = new Float32Array(SG_GN * SG_GN);
  private sgFx = new Float32Array(SG_GN * SG_GN);
  private sgFz = new Float32Array(SG_GN * SG_GN);
  private sgAx = new Float64Array(N_STARS);
  private sgAz = new Float64Array(N_STARS);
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
  private sgGlowBytes = new Uint8Array(GLOW_N * GLOW_N);
  private sgGlowDens = new Float32Array(GLOW_N * GLOW_N);
  private sgGlowBlur = new Float32Array(GLOW_N * GLOW_N);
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
    // structure (bar, arms, lopsidedness) is the REAL evolving mass
    // distribution, not artwork. The colour ramp is decorative: dense inner
    // regions read as warm old-population light, thinner arms as cooler blue.
    this.sgGlowTex = new THREE.DataTexture(this.sgGlowBytes, GLOW_N, GLOW_N, THREE.RedFormat, THREE.UnsignedByteType);
    this.sgGlowTex.magFilter = THREE.LinearFilter;
    this.sgGlowTex.minFilter = THREE.LinearFilter;
    this.sgGlowMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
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
          vUv = uv;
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
          float d = 0.36 * texture2D(dens, vUv).r
                  + 0.16 * (texture2D(dens, vUv + vec2(texel, 0.0)).r + texture2D(dens, vUv - vec2(texel, 0.0)).r
                          + texture2D(dens, vUv + vec2(0.0, texel)).r + texture2D(dens, vUv - vec2(0.0, texel)).r);
          float r01 = length(vUv - 0.5) * 2.0;
          // Brightness rises faster than density at the faint end, so the
          // outskirts fall to black instead of forming a flat plate.
          float b = d * sqrt(d) * (1.7 - 0.7 * d);
          // The star points and the black hole already blaze at the very
          // centre; hold the glow back there.
          b *= mix(0.45, 1.0, smoothstep(0.02, 0.16, r01));
          vec3 col = mix(edgeColor, midColor, smoothstep(0.06, 0.42, d));
          col = mix(col, coreColor, smoothstep(0.45, 0.9, d));
          float edge = 1.0 - smoothstep(0.85, 1.0, r01);
          gl_FragColor = vec4(col, b * edge * 0.85 * alphaGlobal);
        }
      `
    });
    const glowGeom = new THREE.PlaneGeometry(2 * this.sgSpan(), 2 * this.sgSpan());
    this.sgGlowMesh = new THREE.Mesh(glowGeom, this.sgGlowMat);
    this.sgGlowMesh.rotation.x = -Math.PI / 2;
    this.sgGlowMesh.visible = false;
    (this.sgGlowMesh as any).raycast = () => {};   // never intercepts picks
    this.scene.add(this.sgGlowMesh);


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

      // Color by radius (hot blue inner, warm yellow/red outer).
      // ~6% of stars get an HDR boost (>1.0) so they punch through the
      // ACES tonemap as bright sparkle — reads as the brightest local
      // suns, makes the disk feel populated rather than dust-like.
      const hue = (gr < 4) ? 0.07 + 0.05 * rng() : 0.58 + 0.08 * rng();
      const sat = 0.5 + 0.3 * rng();
      const lit = 0.78 + 0.22 * rng();
      const c = new THREE.Color().setHSL(hue, sat, lit);
      if (rng() < 0.06) c.multiplyScalar(1.8);
      colors[i * 3 + 0] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;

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
      const birth = 0.05 + rng() * 0.8;     // Gyr
      this.stars.push({
        body, baseColor: c,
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

    this.starMaterial = new THREE.PointsMaterial({
      // Each point is a whole solar system. Finer size (0.13) paired with the
      // denser 16,000-star count keeps individual points crisp while the field
      // reads as a continuous spiral wash. Additive blending + ACES tonemap
      // composite into a bright wash at zoom-out.
      size: 0.13, sizeAttenuation: true,
      vertexColors: true,
      transparent: true, depthWrite: false, opacity: 1.0,
      blending: THREE.AdditiveBlending,
      map: radialGlow(64, '#ffffff', '#ffe0c0', 'rgba(0,0,0,0)')
    });
    this.points = new THREE.Points(this.starGeom, this.starMaterial);
    this.points.userData = { type: 'starcloud' };
    this.scene.add(this.points);
    // Stars are clickable for focus-pin (drill into THIS star's system).
    // Adding the Points cloud to the draggable group lets Drag.ts raycast
    // hit individual stars; pick() below resolves intersection.index → star.
    this.draggable.add(this.points);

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
    dens.fill(0);
    for (const s of this.stars) {
      if (s.state === 'absorbed') continue;
      const fx = (s.body.pos[0] - ox) * inv, fz = (s.body.pos[2] - oz) * inv;
      const i0 = Math.floor(fx), j0 = Math.floor(fz), tx = fx - i0, tz = fz - j0;
      if (i0 >= 0 && i0 < N && j0 >= 0 && j0 < N) dens[j0 * N + i0] += m * (1 - tx) * (1 - tz);
      if (i0 + 1 < N && j0 >= 0 && j0 < N) dens[j0 * N + i0 + 1] += m * tx * (1 - tz);
      if (i0 >= 0 && i0 < N && j0 + 1 < N) dens[(j0 + 1) * N + i0] += m * (1 - tx) * tz;
      if (i0 + 1 < N && j0 + 1 < N) dens[(j0 + 1) * N + i0 + 1] += m * tx * tz;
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

  // Newtonian field at a point: PM grid + softened central mass, blended to
  // the ANALYTIC enclosed-mass pull near/beyond the grid edge. The PM grid
  // truncates at sgSpan(), which would strand outliers on a force cliff; the
  // analytic tail keeps them on the paper's RAR (deep-MOND binding) instead.
  private sgNewton(x: number, z: number, cx: number, cz: number, bx = cx, bz = cz): [number, number] {
    const X = x - cx, Z = z - cz, BX = x - bx, BZ = z - bz;
    let [gx, gz] = this.sgSample(x, z, cx, cz);
    const r2 = BX * BX + BZ * BZ + this.sgBhH * this.sgBhH + SG_BH_SOFT2, inv = 1 / Math.sqrt(r2), inv3 = inv * inv * inv, fb = G_SIM * this.sgBhMass * inv3;
    gx += -fb * BX; gz += -fb * BZ;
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

  // Total acceleration per star: Newtonian (mesh + softened central mass, with
  // the analytic far-field blend of sgNewton) plus the carrier's response
  // (sgExcess). This is the hot loop, so the three helpers are inlined here
  // with no per-star allocation; it must stay identical to
  // sgNewton() + sgExcess(), which the initial conditions use.
  //
  // (cx, cz) is the disk centre; (bx, bz) is the central mass, which need not
  // sit there, at height bh above the disk plane. The same pass sums the
  // stars' pull back on that mass (Newton's third law, same softening), so
  // the pair conserves in-plane momentum. The stars stay in their plane: only
  // the in-plane part of the hole's pull moves them.
  private sgComputeAccel(cx: number, cz: number, bx = cx, bz = cz, bh = 0) {
    this.sgField(cx, cz);
    this.sgBx = bx; this.sgBz = bz; this.sgBhH = bh;
    const soft2 = SG_BH_SOFT2 + bh * bh;
    let sumX = 0, sumZ = 0, sumQ = 0;
    const stars = this.stars, N = SG_GN, span = this.sgSpan(), inv = 1 / this.sgCell();
    const ox = cx - span, oz = cz - span, Fx = this.sgFx, Fz = this.sgFz;
    const w0 = 0.78 * span, a0 = this.a0Eff, GMbh = G_SIM * this.sgBhMass, Rd = this.sgRd, Md = this.sgDiskMass;
    const ax = this.sgAx, az = this.sgAz, top = N - 1;
    for (let i = 0; i < stars.length; i++) {
      const s = stars[i];
      if (s.state === 'absorbed') { ax[i] = 0; az[i] = 0; continue; }
      const p = s.body.pos, X = p[0] - cx, Z = p[2] - cz, BX = p[0] - bx, BZ = p[2] - bz;
      // bilinear sample of the mesh field (clamped at the grid edge)
      const fx = (p[0] - ox) * inv, fz = (p[2] - oz) * inv;
      const i0 = Math.floor(fx), j0 = Math.floor(fz), tx = fx - i0, tz = fz - j0;
      const ia = i0 < 0 ? 0 : i0 > top ? top : i0, ib = i0 + 1 < 0 ? 0 : i0 + 1 > top ? top : i0 + 1;
      const ja = (j0 < 0 ? 0 : j0 > top ? top : j0) * N, jb = (j0 + 1 < 0 ? 0 : j0 + 1 > top ? top : j0 + 1) * N;
      let gx = (Fx[ja + ia] * (1 - tx) + Fx[ja + ib] * tx) * (1 - tz) + (Fx[jb + ia] * (1 - tx) + Fx[jb + ib] * tx) * tz;
      let gz = (Fz[ja + ia] * (1 - tx) + Fz[ja + ib] * tx) * (1 - tz) + (Fz[jb + ia] * (1 - tx) + Fz[jb + ib] * tx) * tz;
      // softened central mass
      const q = 1 / Math.sqrt(BX * BX + BZ * BZ + soft2), q3 = q * q * q, fb = GMbh * q3;
      gx -= fb * BX; gz -= fb * BZ;
      sumX += q3 * BX; sumZ += q3 * BZ; sumQ += q3;
      const r = Math.sqrt(X * X + Z * Z) + 1e-6;
      if (r > w0) {                       // blend to the analytic enclosed-mass pull near the grid edge
        const x1 = r / Rd, gFar = G_SIM * (this.sgBhMass + Md * (1 - (1 + x1) * Math.exp(-x1))) / (r * r);
        const w = Math.min(1, (r - w0) / (span - w0));
        gx = (1 - w) * gx - w * gFar * X / r;
        gz = (1 - w) * gz - w * gFar * Z / r;
      }
      // response on the radial component: ν − 1 = n_B = 1/(e^{√y} − 1)
      const gR = (gx * X + gz * Z) / r;
      const y = (gR < 0 ? -gR : gR) / a0;
      const k = (nuRAR(y) - 1) * gR / r;
      ax[i] = gx + k * X; az[i] = gz + k * Z;
    }
    // Acceleration of the central mass: the stars' summed pull, plus the same
    // response a star at that place would feel. Above the plane the director
    // is still radial from the disk centre, now in three dimensions.
    const mStar = G_SIM * Md / N_STARS;
    let bax = mStar * sumX, bay = -mStar * bh * sumQ, baz = mStar * sumZ;
    const RX = bx - cx, RZ = bz - cz, rb = Math.sqrt(RX * RX + bh * bh + RZ * RZ);
    if (rb > 1e-6) {
      const gR = (bax * RX + bay * bh + baz * RZ) / rb;
      const k = (nuRAR((gR < 0 ? -gR : gR) / a0) - 1) * gR / rb;
      bax += k * RX; bay += k * bh; baz += k * RZ;
    }
    this.sgBhAx = bax; this.sgBhAy = bay; this.sgBhAz = baz;
  }

  // Field felt by a test body in the disk plane (the small black holes):
  // mesh + central mass + response, exactly as for a star.
  private sgTestAccel(x: number, z: number): [number, number] {
    const cx = this.sgCx, cz = this.sgCz;
    const [gx, gz] = this.sgNewton(x, z, cx, cz, this.sgBx, this.sgBz);
    const [ex, ez] = this.sgExcess(gx, gz, x - cx, z - cz);
    return [gx + ex, gz + ez];
  }

  // Move the disk centre to the centre of mass of the stars near it.
  private sgRecentre() {
    const cx = this.sgCx, cz = this.sgCz, lim2 = (1.5 * R_GAL) ** 2;
    let sx = 0, sz = 0, n = 0;
    for (const s of this.stars) {
      if (s.state === 'absorbed') continue;
      const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz;
      if (X * X + Z * Z > lim2) continue;
      sx += X; sz += Z; n++;
    }
    if (n > 0) { this.sgCx = cx + sx / n; this.sgCz = cz + sz / n; }
  }

  // The carrier's response to the baryonic field (paper §15, "direction-
  // stiffness completion for resolved disks"). The excess flux is
  //   J_⊥ = n_B(x̃) (ê·∇Φ_b) ê,   x̃ = (|ê·∇Φ_b| / a₀)^{1/2},   n_B = 1/(e^x − 1),
  // with ê a stiff, near-radial director: its coherence length (≈ 6 kpc in
  // the Milky Way) is far larger than the disk's thickness or an arm's
  // width, so it cannot follow local structure. Here ê is the radial unit
  // vector from the galaxy's centre, and the in-plane excess is taken as J_⊥
  // itself. That is exact for an axisymmetric disk and matches the paper's
  // full Poisson solve to ~0.01 dex on real rotation curves.
  //
  // What this changes versus boosting the whole vector by ν(|g|): the
  // tangential pull of a bar or an arm stays Newtonian. The local form
  // amplified exactly those torques by ν > 1 in the outer disk, which is
  // what flung arms outward and inflated the disk.
  private sgExcess(gx: number, gz: number, X: number, Z: number): [number, number] {
    const r = Math.sqrt(X * X + Z * Z) + 1e-9;
    const gR = (gx * X + gz * Z) / r;                       // radial component (negative = inward)
    const nB = nuRAR(Math.abs(gR) / this.a0Eff) - 1;        // ν = 1 + n_B
    const k = nB * gR / r;
    return [k * X, k * Z];
  }

  // (Re)seed a warm, Q-stable exponential disk around the SMBH and prime accel.
  private sgInit(cx: number, cy: number, cz: number) {
    const Q = this.sgQv;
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
      s.yOff = (Math.random() - 0.5) * 0.4 * Math.exp(-r / 8);
      s.body.pos[1] = cy + s.yOff;
      if (s.state === 'absorbed') s.state = 'main';
    }
    this.sgField(cx, cz);
    // azimuthally-averaged actual circular speed from the field
    const NB = 48, vcb = new Float64Array(NB), cnt = new Float64Array(NB);
    for (const s of this.stars) {
      const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz, r = Math.hypot(X, Z);
      const [gx, gz] = this.sgNewton(s.body.pos[0], s.body.pos[2], cx, cz);
      const [ex, ez] = this.sgExcess(gx, gz, X, Z);
      const gr = -((gx + ex) * X + (gz + ez) * Z) / Math.max(r, 1e-3);
      const bn = Math.min(NB - 1, (r / R_GAL * NB) | 0); if (gr > 0) { vcb[bn] += Math.sqrt(gr * r); cnt[bn]++; }
    }
    for (let bn = 0; bn < NB; bn++) vcb[bn] = cnt[bn] > 0 ? vcb[bn] / cnt[bn] : (bn > 0 ? vcb[bn - 1] : 0);
    for (let p = 0; p < 2; p++) { const t = vcb.slice(); for (let bn = 1; bn < NB - 1; bn++) vcb[bn] = (t[bn - 1] + t[bn] + t[bn + 1]) / 3; }
    const S0 = this.sgDiskMass / (2 * Math.PI * this.sgRd * this.sgRd);
    for (const s of this.stars) {
      const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz, r = Math.hypot(X, Z), th = Math.atan2(Z, X);
      const v = vcb[Math.min(NB - 1, (r / R_GAL * NB) | 0)], O = v / Math.max(r, 1e-3), k = Math.SQRT2 * O;
      const Sig = S0 * Math.exp(-r / this.sgRd);
      const gbar = G_SIM * (this.sgBhMass + this.sgDiskMass * (1 - (1 + r / this.sgRd) * Math.exp(-r / this.sgRd))) / Math.max(r * r, 1e-3);
      let sR = Q * 3.36 * G_SIM * nuRAR(gbar / this.a0Eff) * Sig / Math.max(k, 1e-3);
      // Epicyclic setup is invalid inside ~0.7 Rd (Springel/makedisk floor the
      // centre for the same reason): cap the central dispersion harder and
      // floor the mean rotation so inner stars orbit instead of raining in.
      sR = Math.min(sR, (r < 0.7 * this.sgRd ? 0.30 : 0.45) * v + 1e-6);
      const sPhi = sR * k / (2 * Math.max(O, 1e-3));
      const vm = Math.sqrt(Math.max(0.30 * v * v, v * v - sR * sR * (2 * r / this.sgRd - 0.5)));
      const g1 = this.sgGauss(), g2 = this.sgGauss(), tx = -Math.sin(th), tz = Math.cos(th);
      s.body.vel[0] = tx * vm + g1 * sR * Math.cos(th) - Math.sin(th) * g2 * sPhi;
      s.body.vel[2] = tz * vm + g1 * sR * Math.sin(th) + Math.cos(th) * g2 * sPhi;
      s.body.vel[1] = 0;
    }
    // The small black holes are test bodies in the same field: put each on
    // the circular orbit at its radius, circling the way it already was.
    for (const bh of this.bhs) {
      if (bh.isCentral) continue;
      const b = bh.body, X = b.pos[0] - cx, Z = b.pos[2] - cz, r = Math.hypot(X, Z);
      if (r < 1e-3) continue;
      const v = vcb[Math.min(NB - 1, (r / R_GAL * NB) | 0)];
      const sgn = X * b.vel[2] - Z * b.vel[0] < 0 ? -1 : 1;
      b.vel[0] = -sgn * Z / r * v; b.vel[1] = 0; b.vel[2] = sgn * X / r * v;
    }
    this.sgCx = cx; this.sgCy = cy; this.sgCz = cz;
    this.sgBhVx = 0; this.sgBhVy = 0; this.sgBhVz = 0;
    this.sgAx.fill(0); this.sgAz.fill(0);
    this.sgComputeAccel(cx, cz);
    let re = 0, n = 0; for (const s of this.stars) { const X = s.body.pos[0] - cx, Z = s.body.pos[2] - cz; re += X * X + Z * Z; n++; }
    this.sgInitRrms = Math.sqrt(re / Math.max(n, 1));
  }

  // Refresh the starlight texture: bin the stars (CIC) on the fine glow
  // grid, smooth with two separable [1 2 1] passes (visual only — forces are
  // untouched), then tone-map into bytes. ~50k ops per frame.
  private sgRefreshGlow(cx: number, cz: number) {
    const N = GLOW_N, span = this.sgSpan(), inv = N / (2 * span);
    const ox = cx - span, oz = cz - span;
    const src = this.sgGlowDens, tmp = this.sgGlowBlur, out = this.sgGlowBytes;
    src.fill(0);
    for (const s of this.stars) {
      if (s.state === 'absorbed') continue;
      const fx = (s.body.pos[0] - ox) * inv - 0.5, fz = (s.body.pos[2] - oz) * inv - 0.5;
      const i0 = Math.floor(fx), j0 = Math.floor(fz);
      if (i0 < 0 || j0 < 0 || i0 >= N - 1 || j0 >= N - 1) continue;
      const tx = fx - i0, tz = fz - j0, k = j0 * N + i0;
      src[k] += (1 - tx) * (1 - tz); src[k + 1] += tx * (1 - tz);
      src[k + N] += (1 - tx) * tz;   src[k + N + 1] += tx * tz;
    }
    for (let pass = 0; pass < 2; pass++) {
      for (let j = 0; j < N; j++) {
        const r = j * N;
        for (let i = 0; i < N; i++) {
          tmp[r + i] = 0.25 * src[r + (i > 0 ? i - 1 : i)] + 0.5 * src[r + i] + 0.25 * src[r + (i < N - 1 ? i + 1 : i)];
        }
      }
      for (let j = 0; j < N; j++) {
        const up = (j > 0 ? j - 1 : j) * N, mid = j * N, dn = (j < N - 1 ? j + 1 : j) * N;
        for (let i = 0; i < N; i++) src[mid + i] = 0.25 * tmp[up + i] + 0.5 * tmp[mid + i] + 0.25 * tmp[dn + i];
      }
    }
    // Normalise to the star count so the look does not depend on N_STARS.
    const k = 0.10 * (16000 / N_STARS);
    for (let q = 0; q < N * N; q++) out[q] = (255 * (1 - Math.exp(-k * src[q]))) | 0;
    this.sgGlowTex.needsUpdate = true;
  }

  // One leapfrog (KDK) step + health metrics. The disk is held thin (y = the
  // disk plane). The central black hole is a body in the same field: it is
  // pulled by the stars and pulls them back, so if it is moved off-centre the
  // two settle again at the rate gravity sets. Nothing is repositioned by hand.
  private sgUpdate(visDt: number, central: BHView | undefined) {
    const stars = this.stars, cy = this.sgCy;
    const hole = central?.body;
    const free = !!hole && !this.centralHeld;
    if (!free) { this.sgBhVx = 0; this.sgBhVy = 0; this.sgBhVz = 0; }
    const dt = Math.min(Math.abs(visDt), SG_DT_MAX);
    if (dt > 1e-6) {
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i]; if (s.state === 'absorbed') continue;
        s.body.vel[0] += 0.5 * dt * this.sgAx[i]; s.body.vel[2] += 0.5 * dt * this.sgAz[i];
        s.body.pos[0] += dt * s.body.vel[0]; s.body.pos[2] += dt * s.body.vel[2];
        s.body.pos[1] = cy + s.yOff;
      }
      if (free) {
        this.sgBhVx += 0.5 * dt * this.sgBhAx; this.sgBhVy += 0.5 * dt * this.sgBhAy; this.sgBhVz += 0.5 * dt * this.sgBhAz;
        hole!.pos[0] += dt * this.sgBhVx; hole!.pos[1] += dt * this.sgBhVy; hole!.pos[2] += dt * this.sgBhVz;
      }
      this.sgRecentre();
      this.sgComputeAccel(this.sgCx, this.sgCz, hole ? hole.pos[0] : this.sgCx, hole ? hole.pos[2] : this.sgCz, hole ? hole.pos[1] - cy : 0);
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i]; if (s.state === 'absorbed') continue;
        s.body.vel[0] += 0.5 * dt * this.sgAx[i]; s.body.vel[2] += 0.5 * dt * this.sgAz[i];
      }
      if (free) { this.sgBhVx += 0.5 * dt * this.sgBhAx; this.sgBhVy += 0.5 * dt * this.sgBhAy; this.sgBhVz += 0.5 * dt * this.sgBhAz; }
      // Stay in the frame of the galaxy's own centre of mass. The response
      // and the grid-edge blend are not exactly momentum-conserving, and the
      // leftover would let the whole galaxy creep out of view over minutes.
      {
        const ms = this.sgDiskMass / N_STARS;
        let px = 0, pz = 0, m = 0;
        for (const st of stars) { if (st.state === 'absorbed') continue; px += st.body.vel[0]; pz += st.body.vel[2]; m++; }
        px *= ms; pz *= ms; m *= ms;
        if (free) { px += this.sgBhMass * this.sgBhVx; pz += this.sgBhMass * this.sgBhVz; m += this.sgBhMass; }
        if (m > 0) {
          const ux = px / m, uz = pz / m;
          for (const st of stars) { if (st.state === 'absorbed') continue; st.body.vel[0] -= ux; st.body.vel[2] -= uz; }
          if (free) { this.sgBhVx -= ux; this.sgBhVz -= uz; }
        }
      }
      // Small black holes: test bodies in the same field (kick, then drift).
      for (const bh of this.bhs) {
        const b = bh.body;
        if (bh.isCentral || b.fixed) continue;
        const [ax, az] = this.sgTestAccel(b.pos[0], b.pos[2]);
        b.vel[0] += dt * ax; b.vel[2] += dt * az; b.vel[1] = 0;
        b.pos[0] += dt * b.vel[0]; b.pos[2] += dt * b.vel[2];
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

    // Visual integration step. Old behaviour clamped dt at 0.06 sim_sec
    // per frame, which meant any speed slider position above ~Day/s
    // saturated to the same orbital rate — Myr/s and Gyr/s looked
    // identical. visualRatePerWall maps speedExp logarithmically so
    // each chip preset produces a visibly distinct orbital advance,
    // capped at 200 sim_sec/wall_sec for stability + perf.
    const visPerWall = visualRatePerWall(ctx.rate);
    const visDt = visPerWall * ctx.dtWall * Math.sign(ctx.rate || 1);
    this.time += visDt;
    this.wallTime += ctx.dtWall;
    // Cosmic-time-driven assembly: the disk and stars fade up as the
    // galaxy forms. Roughly: nothing pre-first-stars (≲100 Myr), assembling
    // through 1 Gyr, fully visible by ~3 Gyr. Past that, slow brightening
    // tracks SMBH growth.
    const tG = ctx.time;          // Gyr
    // Epoch-dependent acceleration scale, a₀(z) = ε c H(z). Held at its value
    // at z = 8 before galaxies exist. A jump of more than ~15 % in one frame
    // is a time scrub, not evolution: the disk is then re-seeded in
    // equilibrium at the new epoch instead of being left to ring.
    {
      const aNow = Math.max(scaleFactor(tG), 1 / (1 + checkpoints.Z_GALAXIES));
      const a0New = A0_SIM * hubbleRatio(aNow);
      if (this.sgActive && Math.abs(Math.log(a0New / this.a0Eff)) > 0.15) this.sgReseed = true;
      this.a0Eff = a0New;
    }
    const galaxyAlpha = Math.min(1, Math.max(0, (tG - 0.1) / 2.0));
    // Bumped baseline from 0.15 — at low galaxyAlpha (early in cosmic time
    // or as a freshly-mounted regime) stars were so faint that with bloom
    // off the disk looked empty. 0.45 lets the dimmest unborn stars still
    // glint.
    // Floor at 0.62 so the surrounding star field never dims to near-nothing
    // when galaxyAlpha is low (early assembly / freshly-mounted regime).
    this.starMaterial.opacity = Math.max(0.45 + 0.55 * galaxyAlpha, 0.62);
    // The point cloud and its starlight carry the whole image.
    this.starMaterial.size = 0.19;
    this.starMaterial.opacity = 1.0;
    // Central SMBH grows with time (visualised as a slow accretion-disk
    // scale-up). Multiplier 0.85 → 1.15 from the Big Bang to today.
    const smbhGrowth = 0.85 + 0.3 * Math.min(1, tG / T_UNIV);
    // Visual-only shrink applied to every BH mesh so black holes don't swamp
    // the disk. Physics (merger reach, q-shell) derives from mass/rs, not mesh
    // scale, so this is purely cosmetic.
    const VISUAL_BH_SCALE = 0.35;
    for (const bh of this.bhs) {
      bh.mesh.scale.setScalar((bh.isCentral ? smbhGrowth : 1) * VISUAL_BH_SCALE);
      if (bh.isCentral && this.centralGrab) {
        // About 2 % of the view height in radius, whatever the zoom.
        this.centralGrab.scale.setScalar(0.02 * this.camera.position.distanceTo(bh.mesh.position) / bh.mesh.scale.x);
      }
    }
    for (const b of this.bhs) b.mesh.tick(this.time);

    // Black holes that come within each other's merger reach coalesce.
    for (let k = 0; k < 4 && this.mergeBHs(); k++) { /* one pair per pass */ }

    // Disk, central black hole and small black holes all move in one field
    // (sgUpdate). The disk is NOT tied to the hole: move the hole and the
    // stars respond to its new pull while it falls back through them.
    const centralBH = this.bhs.find(b => b.isCentral);
    {
      if (!this.sgActive || this.sgReseed) {
        if (centralBH) {
          if (!this.sgActive) { this.sgCx = centralBH.body.pos[0]; this.sgCy = centralBH.body.pos[1]; this.sgCz = centralBH.body.pos[2]; }
          else { centralBH.body.pos[0] = this.sgCx; centralBH.body.pos[1] = this.sgCy; centralBH.body.pos[2] = this.sgCz; }
        }
        // Seeded in equilibrium about the disk centre, with the hole at it.
        this.sgInit(this.sgCx, this.sgCy, this.sgCz);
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
    if (glowOn) {
      if ((this.sgGlowTick++ & 1) === 0) this.sgRefreshGlow(cx, cz);   // every other frame is plenty for unresolved light
      this.sgGlowMesh.position.set(cx, cy - 0.15, cz);
      (this.sgGlowMat.uniforms.alphaGlobal as { value: number }).value = galaxyAlpha;
    }
    // Push positions + lifecycle-driven colors into the point cloud.
    // Per-star: compute age, redden+brighten as we approach the lifetime,
    // then either flash (supernova → spawn a new stellar BH) or fade
    // (low-mass → white dwarf).
    const arr = this.posAttr.array as Float32Array;
    const col = this.colAttr.array as Float32Array;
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

      let r = s.baseColor.r, g = s.baseColor.g, b = s.baseColor.b;
      if (age < 0) {
        // Pre-ignition (unborn)
        r = g = b = 0;
      } else if (s.state === 'main') {
        const frac = age / s.lifetime;
        if (frac < 0.85) {
          // Main sequence — base color (slight blue dim while young)
          const young = 1 - 0.15 * (1 - frac / 0.85);
          r *= young; g *= young; b *= young;
        } else if (frac < 1.0) {
          // Subgiant → giant: redden and brighten
          const x = (frac - 0.85) / 0.15;        // 0..1
          r = r * (1 + 0.6 * x) + 0.4 * x;
          g = g * (1 + 0.2 * x);
          b = b * (1 - 0.4 * x);
          if (frac > 0.97) s.state = 'giant';
        } else {
          // Death event begins — spawn an explosion sprite
          s.state = 'dead';
          s.deathT = tG;
          this.spawnSNFlare(s, tG);
        }
      }
      if (s.state === 'giant') {
        // Late red-giant phase — keep red & bright until death
        const frac = age / s.lifetime;
        r = Math.min(1.4, r + 0.5);
        g = Math.min(0.9, g * 0.6);
        b = Math.min(0.5, b * 0.4);
        if (frac > 1.0) {
          s.state = 'dead';
          s.deathT = tG;
          this.spawnSNFlare(s, tG);
        }
      }
      if (s.state === 'absorbed') {
        // Swallowed by a BH: a brief tidal-shred flash, then gone for good.
        // No remnant point and no spawned BH, so nothing lingers on the BH.
        const sinceEaten = tG - s.deathT;
        if (sinceEaten < FLASH_DURATION) {
          const flash = 1 - sinceEaten / FLASH_DURATION;
          r = 1.4 * flash + 0.15; g = 1.0 * flash + 0.10; b = 1.5 * flash + 0.25;
        } else {
          r = g = b = 0;
        }
      }
      if (s.state === 'dead') {
        const sinceDeath = tG - s.deathT;
        if (sinceDeath < FLASH_DURATION) {
          // Death flash: white-hot for both channels. ACES tone-mapper
          // turns these HDR values into a clean overexposed dot.
          const flash = 1 - sinceDeath / FLASH_DURATION;
          if (s.mass >= SUPERNOVA_MASS) {
            r = 3 * flash + 1; g = 3 * flash + 0.6; b = 2 * flash + 0.3;
          } else {
            // Planetary-nebula style softer flare
            r = 1.6 * flash + 0.4; g = 1.4 * flash + 0.3; b = 1.0 * flash + 0.5;
          }
        } else if (s.mass >= SUPERNOVA_MASS) {
          // Massive → core-collapse BH. Spawn once, then make star invisible.
          if (!s.spawnedBH) {
            s.spawnedBH = true;
            this.spawnStellarBHFromSupernova(s);
          }
          r = g = b = 0;
        } else {
          // Low-mass → cooling white dwarf. Tiny, dim, slightly blue. Capped
          // faint so old dwarfs read as embers, not bright points.
          const cooled = Math.exp(-sinceDeath * 0.6);     // fade over Gyr
          r = Math.min(0.30 * cooled, 0.16);
          g = Math.min(0.40 * cooled, 0.22);
          b = Math.min(0.55 * cooled, 0.34);
        }
      }
      col[i * 3 + 0] = r;
      col[i * 3 + 1] = g;
      col[i * 3 + 2] = b;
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
          // Only the hole moves. The stars are not carried: they feel its pull
          // from wherever it is. A plain drag slides it at its current height,
          // within the force grid; with Shift it goes straight up or down.
          if (lift) {
            bh.body.pos[1] = this.sgCy + Math.max(-R_GAL, Math.min(R_GAL, p.y - this.sgCy));
          } else {
            let X = p.x - this.sgCx, Z = p.z - this.sgCz;
            const r = Math.hypot(X, Z), rMax = 1.3 * R_GAL;
            if (r > rMax) { X *= rMax / r; Z *= rMax / r; }
            bh.body.pos[0] = this.sgCx + X; bh.body.pos[2] = this.sgCz + Z;
          }
          this.centralHeld = true;
        },
        onDragEnd: () => {
          // Let go at rest. From here gravity alone moves it.
          this.centralHeld = false;
          this.sgBhVx = 0; this.sgBhVy = 0; this.sgBhVz = 0;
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
        ? 'q(r) = 1 − 2GM/c²r → q = 0 at horizon. S_BH = A/4 from ln 2 per face. Scrambling floor t_scr ≳ βℏ/(2π)·ln(S/k_B) — Vikram, Shou, Galitski PRL 2026. Drag it and only the hole moves: the stars feel its pull from the new place, and it falls back through them at the rate gravity sets. Hold Shift while dragging to lift it above or below the disk.'
        : 'Collapsed massive star. Same N² = q as the SMBH; T_H ∝ 1/M runs hotter, so t_scr ∝ M·ln M is much shorter.'
    };
  }
}
