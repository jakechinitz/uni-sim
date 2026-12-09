// Two galaxies. They start far enough apart that each barely feels the other;
// drag one toward the other by its central black hole and let go.
//
// Physics, per galaxy (same ingredients as the live-universe galaxy, lighter):
//   stars   an exponential disk of particles, each drawn from its own mass
//           (Salpeter masses, mass–luminosity relation, blackbody colour);
//   stock   the galaxy's retained stock (paper App. O.3) as live collisionless
//           particles, seeded on the response law around the disk:
//           enclosed stock M_R(<r) = n* M_b(<r), n* = 1/(e^x − 1), x = √(g_b/a₀);
//   hole    a softened central mass, drawn as a black hole at the stock's centre.
//
// Gravity. Every particle, of either galaxy, feels the enclosed-mass (monopole)
// pull of each of the four components about that component's own centre, plus
// the two central masses. The pull of one galaxy varies across the other, so
// tides, bridges and tails come out of this on their own. What it leaves out:
// the disks have no mesh self-gravity here (no bars of their own; the arms you
// see are tidal), and the paper's contact selection is not run in this scene.
//
// The grab moves a whole galaxy (stars, stock and hole) by hand and sets it
// down at rest. Everything after release is gravity.

import * as THREE from 'three';
import { Anchor, AnchorContext } from './Anchor';
import type { DragTarget, HoverInfo } from '../regimes/Regime';
import { BlackHole } from '../render/BlackHole';
import { nuRAR } from '../core/Gravity';
import { imfSample, msLuminosity, msRadius, effTemp, blackbodyRGB, buildPopulationLight } from '../core/StellarLifecycle';
import { mulberry32 } from '../core/Rng';

// Units and scales match the live-universe galaxy (GalaxyRegime).
const G = 0.0008;
const A0 = 0.012;
const R_DISK = 18, RD = 5, Z0 = 0.25;
const DISK_MASS = 1400, CORE_MASS = 80, CORE_SOFT2 = 9;
const N_STAR = 7000, N_STOCK = 5000;
const STOCK_RT = 2.5 * R_DISK, R_MAX = 4 * R_DISK, BINS = 256, SOFT2 = 0.1;
const DT_MAX = 0.12, UNITS_PER_SECOND = 7.2;
const START_SEPARATION = 240;
// camera response for star points (as in GalaxyRegime)
const STAR_GAIN = 0.56, STAR_B_EXP = 0.30, STAR_B_FAINT = 0.12, STAR_B_MIN = 0.26, STAR_B_MAX = 3.6;
const STAR_SIZE = 0.125, STAR_S_EXP = 0.15, STAR_S_MIN = 0.09, STAR_S_MAX = 0.34;
const HAZE_SIZE = 2.2, HAZE_GAIN = 0.02;

interface Galaxy {
  s0: number;                 // first star index
  k0: number;                 // first stock index
  hole: BlackHole;
  holePos: THREE.Vector3;
  cStar: [number, number, number];
  cStock: [number, number, number];
  starCum: Float64Array;      // enclosed star mass about cStar
  stockCum: Float64Array;     // enclosed stock mass about cStock
  mStar: number; mStock: number;
  held: boolean;
}

export class GalaxyPairAnchor extends Anchor {
  draggable = new THREE.Group();
  private gal: Galaxy[] = [];
  // all stars of both galaxies, then all stock of both galaxies
  private sP = new Float32Array(2 * N_STAR * 3);
  private sV = new Float32Array(2 * N_STAR * 3);
  private kP = new Float32Array(2 * N_STOCK * 3);
  private kV = new Float32Array(2 * N_STOCK * 3);
  private sA = new Float32Array(2 * N_STAR * 3);
  private kA = new Float32Array(2 * N_STOCK * 3);
  private starPts!: THREE.Points;
  private hazePts!: THREE.Points;
  private stockPts!: THREE.Points;
  private starMat!: THREE.ShaderMaterial;
  private hazeMat!: THREE.ShaderMaterial;
  private time = 0;
  private wall = 0;
  private stockShowUntil = 0;
  private stockShow = 0;
  private closest = Infinity;

  constructor(aspect: number) {
    super({
      id: 'galaxy-pair',
      title: 'Two galaxies',
      paperRef: 'App. O.3, §15',
      blurb: 'Two galaxies, each with its own stars and retained stock. Drag one by its black hole toward the other and let go.',
      tier: 1,
    }, aspect);
    this.camera.position.set(0, 190, 300);
    this.camera.lookAt(0, 0, 0);
    this.scene.add(this.draggable);
    this.build();
  }

  // ------------------------------------------------------------------ setup
  private build() {
    const rng = mulberry32(90210);
    const gauss = () => Math.sqrt(-2 * Math.log(rng() + 1e-12)) * Math.cos(6.2831853 * rng());
    const dr = R_MAX / BINS;
    // Baryons of one galaxy as a sphere: softened core + exponential disk.
    const mb = (r: number) => CORE_MASS * r * r * r / Math.pow(r * r + CORE_SOFT2, 1.5) + DISK_MASS * (1 - (1 + r / RD) * Math.exp(-r / RD));
    // Stock on the response law, non-decreasing, tapered past STOCK_RT.
    const MR = new Float64Array(BINS + 1);
    let slope = 0;
    for (let i = 1; i <= BINS; i++) {
      const r = i * dr;
      if (r <= STOCK_RT) {
        const g = G * mb(r) / (r * r);
        MR[i] = Math.max(MR[i - 1], r * r * (nuRAR(g / A0) - 1) * g / G);
        slope = (MR[i] - MR[Math.max(0, i - 4)]) / (Math.min(i, 4) * dr);
      } else MR[i] = MR[i - 1] + slope * Math.exp(-(r - STOCK_RT) / (0.15 * STOCK_RT)) * dr;
    }
    const soft = (M: number, r: number) => G * M * r / Math.pow(r * r + SOFT2, 1.5);
    const gTot = new Float64Array(BINS + 1);
    for (let i = 0; i <= BINS; i++) { const r = i * dr; gTot[i] = soft(mb(r), r) + soft(MR[i], r); }
    // Jeans dispersion of the stock
    const sig2 = new Float64Array(BINS);
    { let acc = 0;
      for (let i = BINS - 1; i >= 0; i--) {
        const rm = (i + 0.5) * dr, rho = (MR[i + 1] - MR[i]) / (4 * Math.PI * rm * rm * dr), gm = 0.5 * (gTot[i] + gTot[i + 1]);
        acc += 0.5 * rho * gm * dr; sig2[i] = rho > 0 ? acc / rho : 0; acc += 0.5 * rho * gm * dr;
      } }
    const gAt = (r: number) => { const f = Math.min(BINS - 1e-6, r / dr), i = f | 0; return gTot[i] + (gTot[i + 1] - gTot[i]) * (f - i); };

    const col = new Float32Array(2 * N_STAR * 3), sz = new Float32Array(2 * N_STAR * 2);
    // Two different orientations: one face-on to the orbit plane, one tilted,
    // so a close pass shows a prograde and an inclined response.
    const tilts = [0, 0.7];
    for (let g = 0; g < 2; g++) {
      const cx = (g === 0 ? -0.5 : 0.5) * START_SEPARATION, ct = Math.cos(tilts[g]), stl = Math.sin(tilts[g]);
      const rot = (x: number, y: number, z: number): [number, number, number] => [x, y * ct - z * stl, y * stl + z * ct];
      const s0 = g * N_STAR, k0 = g * N_STOCK;
      for (let n = 0; n < N_STAR; n++) {
        let r: number; do { r = -RD * Math.log((rng() + 1e-12) * (rng() + 1e-12)); } while (r > R_DISK || r < 0.4);
        const th = rng() * 6.2831853, u = Math.min(0.9995, Math.max(0.0005, rng()));
        const y = Z0 * Math.atanh(2 * u - 1);
        const v = Math.sqrt(r * gAt(r)), sR = 0.10 * v;
        const vr = gauss() * sR, vt = v + gauss() * sR * 0.7, vy = gauss() * 0.5 * (v / Math.max(r, 1)) * Z0 * 2;
        const [px, py, pz] = rot(r * Math.cos(th), y, r * Math.sin(th));
        const [vx, vyy, vz] = rot(vr * Math.cos(th) - vt * Math.sin(th), vy, vr * Math.sin(th) + vt * Math.cos(th));
        const i = (s0 + n) * 3;
        this.sP[i] = cx + px; this.sP[i + 1] = py; this.sP[i + 2] = pz;
        this.sV[i] = vx; this.sV[i + 1] = vyy; this.sV[i + 2] = vz;
        // appearance from the star's mass
        const m = imfSample(rng), L = msLuminosity(m), c = blackbodyRGB(effTemp(L, msRadius(m)));
        const B = Math.min(STAR_B_MAX, Math.max(STAR_B_MIN, STAR_GAIN * Math.pow(L, L < 1 ? STAR_B_FAINT : STAR_B_EXP)));
        col[i] = c[0] * B; col[i + 1] = c[1] * B; col[i + 2] = c[2] * B;
        sz[(s0 + n) * 2] = Math.min(STAR_S_MAX, Math.max(STAR_S_MIN, STAR_SIZE * Math.pow(L, STAR_S_EXP)));
        sz[(s0 + n) * 2 + 1] = Math.min(1, Math.max(0, (B - 1.3) / 1.2));
      }
      for (let n = 0; n < N_STOCK; n++) {
        const m = (n + rng()) / N_STOCK * MR[BINS];
        let lo = 0, hi = BINS; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (MR[mid] <= m) lo = mid; else hi = mid; }
        const span = MR[lo + 1] - MR[lo], r = (lo + (span > 0 ? (m - MR[lo]) / span : rng())) * dr;
        const cz = 2 * rng() - 1, sn = Math.sqrt(1 - cz * cz), ph = 6.2831853 * rng(), sg = Math.sqrt(sig2[Math.min(BINS - 1, lo)]);
        const i = (k0 + n) * 3;
        this.kP[i] = cx + r * sn * Math.cos(ph); this.kP[i + 1] = r * cz; this.kP[i + 2] = r * sn * Math.sin(ph);
        this.kV[i] = sg * gauss(); this.kV[i + 1] = sg * gauss(); this.kV[i + 2] = sg * gauss();
      }
      const hole = new BlackHole({ radius: 0.2, diskInner: 2.4, diskOuter: 7, diskTilt: tilts[g] + 0.3,
        hot: new THREE.Color('#fff4d8'), mid: new THREE.Color('#ffaa55'), cool: new THREE.Color(g === 0 ? '#7ad7ff' : '#b890ff') });
      hole.scale.setScalar(1.6);
      hole.userData = { type: 'pair-hole', index: g };
      // invisible grab handle, sized on screen each frame
      const grab = new THREE.Mesh(new THREE.SphereGeometry(1, 12, 8), new THREE.MeshBasicMaterial());
      grab.visible = false; grab.name = 'grab'; hole.add(grab);
      this.draggable.add(hole);
      this.gal.push({ s0, k0, hole, holePos: new THREE.Vector3(cx, 0, 0), cStar: [cx, 0, 0], cStock: [cx, 0, 0],
        starCum: new Float64Array(BINS + 1), stockCum: new Float64Array(BINS + 1), mStar: DISK_MASS / N_STAR, mStock: MR[BINS] / N_STOCK, held: false });
    }

    // star points: tight core, faint halo, spikes on the brightest (camera optics)
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(this.sP, 3).setUsage(THREE.DynamicDrawUsage));
    sg.setAttribute('color', new THREE.BufferAttribute(col, 3));
    sg.setAttribute('sz', new THREE.BufferAttribute(sz, 2));
    this.starMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, uniforms: { uViewH: { value: 720 } },
      vertexShader: `
        attribute vec3 color; attribute vec2 sz; uniform float uViewH;
        varying vec3 vCol; varying float vSpike, vGrow, vFade;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          float px = sz.x * uViewH * 0.5 / max(0.001, -mv.z), minPx = 2.0;
          vFade = px < minPx ? sqrt(px / minPx) : 1.0;
          vGrow = 1.0 + 6.0 * sz.y; vSpike = sz.y; vCol = color;
          gl_PointSize = min(max(px, minPx) * vGrow, 256.0);
        }`,
      fragmentShader: `
        varying vec3 vCol; varying float vSpike, vGrow, vFade;
        void main() {
          vec2 p = (gl_PointCoord - 0.5) * 2.0 * vGrow; float r2 = dot(p, p); vec2 a = abs(p);
          float spikes = vSpike * 0.30 * (exp(-a.y * 10.0) * exp(-a.x * 0.75) + exp(-a.x * 10.0) * exp(-a.y * 0.75));
          float edge = 1.0 - smoothstep(0.72, 1.0, max(a.x, a.y) / vGrow);
          gl_FragColor = vec4(vCol * ((exp(-r2 * 3.5) + 0.10 / (1.0 + r2 * 5.0) + spikes) * edge * vFade), 1.0);
        }`,
    });
    this.starPts = new THREE.Points(sg, this.starMat);
    this.starPts.frustumCulled = false;
    (this.starPts as any).raycast = () => {};
    // unresolved starlight: each parcel's population light, as a wide faint blob where the parcel is
    const pop = buildPopulationLight(40, blackbodyRGB(4300));
    const k = Math.round((Math.log10(6) - pop.log0) / pop.step);
    const hg = new THREE.BufferGeometry();
    hg.setAttribute('position', sg.getAttribute('position'));
    this.hazeMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uViewH: { value: 720 }, uColor: { value: new THREE.Color(pop.rgb[k * 3], pop.rgb[k * 3 + 1], pop.rgb[k * 3 + 2]) } },
      vertexShader: `
        uniform float uViewH; varying float vI;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          float px = ${HAZE_SIZE.toFixed(2)} * uViewH * 0.5 / max(0.001, -mv.z), shown = clamp(px, 3.0, 220.0);
          vI = (px * px) / (shown * shown);
          gl_PointSize = shown;
        }`,
      fragmentShader: `
        uniform vec3 uColor; varying float vI;
        void main() {
          vec2 p = (gl_PointCoord - 0.5) * 2.0; float r2 = dot(p, p);
          if (r2 > 1.0) discard;
          gl_FragColor = vec4(uColor * (${HAZE_GAIN.toFixed(3)} * vI * exp(-r2 * 4.0) * (1.0 - r2)), 1.0);
        }`,
    });
    this.hazePts = new THREE.Points(hg, this.hazeMat);
    this.hazePts.frustumCulled = false;
    (this.hazePts as any).raycast = () => {};
    // the stock, as faint cyan dots while it is being moved
    const kg = new THREE.BufferGeometry();
    kg.setAttribute('position', new THREE.BufferAttribute(this.kP, 3).setUsage(THREE.DynamicDrawUsage));
    this.stockPts = new THREE.Points(kg, new THREE.PointsMaterial({ color: 0x58d6ff, size: 3, sizeAttenuation: false, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
    this.stockPts.frustumCulled = false; this.stockPts.visible = false;
    (this.stockPts as any).raycast = () => {};
    const size = new THREE.Vector2();
    this.starPts.onBeforeRender = (renderer) => {
      renderer.getDrawingBufferSize(size);
      (this.starMat.uniforms.uViewH as { value: number }).value = size.y;
      (this.hazeMat.uniforms.uViewH as { value: number }).value = size.y;
    };
    this.scene.add(this.hazePts, this.starPts, this.stockPts);
    this.tables();
    this.accel();
  }

  // ---------------------------------------------------------------- physics
  // Centres and enclosed-mass tables of each galaxy's stars and stock.
  private tables() {
    const kk = BINS / R_MAX;
    for (const g of this.gal) {
      for (const [P, i0, n, c, cum, m, lim] of [
        [this.sP, g.s0, N_STAR, g.cStar, g.starCum, g.mStar, 1.5 * R_DISK],
        [this.kP, g.k0, N_STOCK, g.cStock, g.stockCum, g.mStock, 1.5 * STOCK_RT],
      ] as [Float32Array, number, number, [number, number, number], Float64Array, number, number][]) {
        let sx = 0, sy = 0, sz = 0, cnt = 0; const l2 = lim * lim;
        for (let q = 0; q < n; q++) {
          const i = (i0 + q) * 3, X = P[i] - c[0], Y = P[i + 1] - c[1], Z = P[i + 2] - c[2];
          if (X * X + Y * Y + Z * Z > l2) continue;
          sx += X; sy += Y; sz += Z; cnt++;
        }
        if (cnt > 0) { c[0] += sx / cnt; c[1] += sy / cnt; c[2] += sz / cnt; }
        cum.fill(0);
        for (let q = 0; q < n; q++) {
          const i = (i0 + q) * 3, X = P[i] - c[0], Y = P[i + 1] - c[1], Z = P[i + 2] - c[2];
          cum[Math.min(BINS - 1, (Math.sqrt(X * X + Y * Y + Z * Z) * kk) | 0) + 1] += m;
        }
        for (let b = 1; b <= BINS; b++) cum[b] += cum[b - 1];
      }
      // The hole sits at its galaxy's stock centre, except while held.
      if (!g.held) g.holePos.set(g.cStock[0], g.cStock[1], g.cStock[2]);
    }
  }

  private accel() {
    const kk = BINS / R_MAX, gal = this.gal;
    const pull = (P: Float32Array, A: Float32Array, n: number) => {
      for (let q = 0; q < n; q++) {
        const i = q * 3, x = P[i], y = P[i + 1], z = P[i + 2];
        let ax = 0, ay = 0, az = 0;
        for (let h = 0; h < 2; h++) {
          const g = gal[h];
          for (let comp = 0; comp < 2; comp++) {
            const c = comp === 0 ? g.cStar : g.cStock, cum = comp === 0 ? g.starCum : g.stockCum;
            const dx = x - c[0], dy = y - c[1], dz = z - c[2], r2 = dx * dx + dy * dy + dz * dz, f = Math.sqrt(r2) * kk, b = f | 0;
            const M = f >= BINS ? cum[BINS] : cum[b] + (cum[b + 1] - cum[b]) * (f - b);
            const s = 1 / Math.sqrt(r2 + SOFT2), k = G * M * s * s * s;
            ax -= k * dx; ay -= k * dy; az -= k * dz;
          }
          const dx = x - g.holePos.x, dy = y - g.holePos.y, dz = z - g.holePos.z, s = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz + CORE_SOFT2), k = G * CORE_MASS * s * s * s;
          ax -= k * dx; ay -= k * dy; az -= k * dz;
        }
        A[i] = ax; A[i + 1] = ay; A[i + 2] = az;
      }
    };
    pull(this.sP, this.sA, 2 * N_STAR);
    pull(this.kP, this.kA, 2 * N_STOCK);
  }

  private step(dt: number) {
    const h = 0.5 * dt;
    for (const [P, V, A] of [[this.sP, this.sV, this.sA], [this.kP, this.kV, this.kA]] as Float32Array[][]) {
      for (let q = 0; q < P.length; q++) { V[q] += h * A[q]; P[q] += dt * V[q]; }
    }
    this.tables();
    this.accel();
    for (const [V, A] of [[this.sV, this.sA], [this.kV, this.kA]] as Float32Array[][]) {
      for (let q = 0; q < V.length; q++) V[q] += h * A[q];
    }
  }

  update(ctx: AnchorContext): void {
    this.wall += ctx.wallDt;
    if (ctx.playing) {
      const dt = Math.min(DT_MAX, ctx.wallDt * UNITS_PER_SECOND);
      if (dt > 1e-6) { this.step(dt); this.time += dt; }
    } else {
      this.tables();
    }
    const a = this.gal[0], b = this.gal[1];
    this.closest = Math.min(this.closest, Math.hypot(a.cStock[0] - b.cStock[0], a.cStock[1] - b.cStock[1], a.cStock[2] - b.cStock[2]));
    for (const g of this.gal) {
      g.hole.position.copy(g.holePos);
      g.hole.tick(this.time);
      g.hole.syncQField(g.hole.position, this.camera.position);
      const grab = g.hole.getObjectByName('grab');
      if (grab) grab.scale.setScalar(0.02 * this.camera.position.distanceTo(g.hole.position) / g.hole.scale.x);
    }
    (this.starPts.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    if (this.gal.some(g => g.held)) this.stockShowUntil = this.wall + 6;
    const want = this.wall < this.stockShowUntil ? 1 : 0;
    this.stockShow += (want - this.stockShow) * Math.min(1, ctx.wallDt * (want ? 4 : 0.8));
    this.stockPts.visible = this.stockShow > 0.01;
    if (this.stockPts.visible) {
      (this.stockPts.material as THREE.PointsMaterial).opacity = 0.5 * this.stockShow;
      (this.stockPts.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  restart(): void {
    for (const g of this.gal) this.draggable.remove(g.hole);
    this.gal = []; this.time = 0; this.closest = Infinity;
    this.scene.remove(this.starPts, this.hazePts, this.stockPts);
    this.build();
  }

  lensSources(): { worldPos: THREE.Vector3; radius: number }[] { return []; }

  // --------------------------------------------------------------- handles
  pick(hit: THREE.Intersection): DragTarget | null {
    let o: THREE.Object3D | null = hit.object;
    while (o && o.userData?.type !== 'pair-hole') o = o.parent;
    if (!o) return null;
    const g = this.gal[o.userData.index as number];
    return {
      id: `pair-${o.userData.index}`,
      object: g.hole,
      worldPos: g.hole.position.clone(),
      dragPlaneNormal: new THREE.Vector3(0, 1, 0),
      dragLift: true,
      onDragMove: (p, lift) => {
        // The hand moves the whole galaxy: its stars, its stock and its hole.
        const d = lift ? new THREE.Vector3(0, p.y - g.holePos.y, 0) : new THREE.Vector3(p.x - g.holePos.x, 0, p.z - g.holePos.z);
        if (d.lengthSq() === 0) { g.held = true; return; }
        // ... and sets it down at rest: its bulk velocity is removed.
        let ux = 0, uy = 0, uz = 0;
        for (let q = 0; q < N_STOCK; q++) { const i = (g.k0 + q) * 3; ux += this.kV[i]; uy += this.kV[i + 1]; uz += this.kV[i + 2]; }
        ux /= N_STOCK; uy /= N_STOCK; uz /= N_STOCK;
        for (const [P, V, i0, n] of [[this.sP, this.sV, g.s0, N_STAR], [this.kP, this.kV, g.k0, N_STOCK]] as [Float32Array, Float32Array, number, number][]) {
          for (let q = 0; q < n; q++) { const i = (i0 + q) * 3; P[i] += d.x; P[i + 1] += d.y; P[i + 2] += d.z; V[i] -= ux; V[i + 1] -= uy; V[i + 2] -= uz; }
        }
        g.holePos.add(d);
        for (const c of [g.cStar, g.cStock]) { c[0] += d.x; c[1] += d.y; c[2] += d.z; }
        g.held = true;
      },
      onDragEnd: () => { g.held = false; this.closest = Infinity; },
    };
  }

  hoverInfo(hit: THREE.Intersection): HoverInfo | null {
    let o: THREE.Object3D | null = hit.object;
    while (o && o.userData?.type !== 'pair-hole') o = o.parent;
    if (!o) return null;
    const idx = o.userData.index as number, g = this.gal[idx], other = this.gal[1 - idx];
    const d = Math.hypot(g.cStock[0] - other.cStock[0], g.cStock[1] - other.cStock[1], g.cStock[2] - other.cStock[2]);
    const mStock = g.stockCum[BINS], mTot = DISK_MASS + CORE_MASS + mStock;
    // the other galaxy's pull here, against this galaxy's own pull on its disk edge
    const tide = (G * (DISK_MASS + CORE_MASS + other.stockCum[BINS]) / Math.max(d * d, 1)) / (G * mTot / (R_DISK * R_DISK));
    return {
      title: `Galaxy ${idx === 0 ? 'A' : 'B'} · drag to move`,
      rows: [
        { k: 'stars', v: `${N_STAR.toLocaleString()} particles` },
        { k: 'stock : stars', v: `${(mStock / (DISK_MASS + CORE_MASS)).toFixed(1)} : 1` },
        { k: 'separation', v: `${d.toFixed(0)} units (${(d / R_DISK).toFixed(1)} disk radii)` },
        { k: "other's pull", v: `${(tide * 100).toFixed(tide < 0.1 ? 1 : 0)} % of own, at the disk edge` },
      ],
      note: 'Drag to move the whole galaxy; hold Shift to lift it. It is set down at rest, and everything after that is gravity. Each galaxy carries its own retained stock, seeded on the response law.',
    };
  }
}
