// SYSTEM: a star + 5-8 planets on Keplerian orbits. Drag any planet/star to perturb.
// Gravity here is Newtonian by the paper's own rule, not just as a limit: the
// response belongs to the galaxy's carrier, and a star inside it carries no
// transverse halo of its own (§15–§16: Q₂^{⊙,⊥} = 0; PPN γ = β = 1).

import * as THREE from 'three';
import { Regime, RegimeContext, DragTarget, HoverInfo } from './Regime';
import { mulberry32 } from '../core/Rng';
import { hashStr } from '../util/hash';
import { radialGlow } from '../render/Glow';
import { Body, accelOnNewton, stepLeapfrog } from '../core/Gravity';
import { TelegrapherField } from '../render/Telegrapher';
import { PhotonField } from '../render/Photons';
import { mainSeqLifetime, SUPERNOVA_MASS } from '../core/StellarLifecycle';
import { BlackHole } from '../render/BlackHole';
import { visualRatePerWall } from '../util/timeScale';

const G_SIM     = 4.0;
const N_BG_STARS = 1400;    // background "galactic neighbourhood" stars

interface PlanetView {
  atmo?: THREE.Sprite;   // soft always-on atmosphere halo
  body: Body;
  mesh: THREE.Mesh;
  trail: THREE.Line;
  trailPositions: Float32Array;
  trailHead: number;
  ring?: THREE.Mesh;
  // Per-planet entanglement halo, parented to mesh so it follows the
  // planet as it orbits (and when the user drags it).
  entHalo: THREE.Sprite;
}

const TRAIL = 256;

// Physical scale of the scene. One astronomical unit is AU_SIM scene units,
// which puts the innermost planet at roughly 0.9–1.1 AU. The time unit is
// then fixed per system by Kepler's third law, P² = a³/M (years, AU, M☉):
// the scene's own dynamics give P_sim = 2π √(a³ / (G_SIM·M_sim)), so one year
// is 2π √(AU_SIM³·M☉ / (G_SIM·M_sim)) scene time units for this star.
const AU_SIM = 29;
const SECONDS_PER_YEAR = 3.156e7;
// Orbits advance at the speed control's literal rate up to this many years
// per wall-second. Beyond it the inner planets would circle many times per
// frame and strobe, so the orbital rate holds here while cosmic time on the
// HUD keeps running at the labelled rate.
const MAX_YEARS_PER_SEC = 20;

export class SystemRegime extends Regime {
  private starBody: Body;
  private starMesh: THREE.Sprite;
  private planets: PlanetView[] = [];
  private fieldLines: THREE.LineSegments;
  private entGroup!: THREE.Group;
  private fieldOpacity = 0;
  private time = 0;
  private wallTime = 0;
  // Scene time units per year for this star (see AU_SIM), the star's initial
  // scene mass, the innermost orbital period, and the current orbital rate.
  private simPerYear = 1;
  private starMass0 = 1;
  private innerPeriodSim = 10;
  private yearsPerSec = 0;
  private rateCapped = false;
  private telegrapher = new TelegrapherField(30, new THREE.Color(0xffd9a0));
  private starLight!: THREE.PointLight;
  // Stellar lifecycle — drives the star's visual evolution at SYSTEM scale
  private starMassMsun = 1.0;
  private starLifetime = 10;        // Gyr
  private starBirth    = 0.1;       // Gyr
  private starBaseScale = 40;
  private starDied = false;
  private remnant: BlackHole | null = null;  // post-supernova remnant
  // Photon field — propSpeed 1000 scene-units/sim-sec → visible at "Light"
  // preset (~5 wall-sec to traverse the system), blurs at faster speeds.
  private photons = new PhotonField(800, 1000, 320, new THREE.Color(0xffeac0), 0.7);
  // Asteroid belt: N test particles on Kepler orbits under the live star
  // gravity (they respond when the star is dragged or loses mass at death).
  private beltN = 900;
  private beltPts!: THREE.Points;
  private beltGeomPos!: THREE.BufferAttribute;
  private beltPx!: Float64Array; private beltPz!: Float64Array; private beltPy!: Float64Array;
  private beltVx!: Float64Array; private beltVz!: Float64Array;
  // Comets: eccentric Kepler orbits + anti-sunward tails (length ∝ 1/r —
  // radiation-pressure direction is real physics; the length law is a cue).
  private comets: {
    px: number; py: number; pz: number; vx: number; vy: number; vz: number;
    head: THREE.Sprite; tail: THREE.Line;
    tailPos: THREE.BufferAttribute; tailCol: THREE.BufferAttribute;
  }[] = [];

  constructor(aspect: number, seed: number) {
    super(aspect);
    this.camera.position.set(0, 80, 230);
    this.camera.lookAt(0, 0, 0);

    const rng = mulberry32(hashStr(`system|${seed}`));

    // Distant "galactic neighbourhood" — sparse field of background stars
    // visible at the edges of the frame so this regime feels embedded in
    // the surrounding galaxy rather than being an isolated set piece.
    const bgGeom = new THREE.BufferGeometry();
    const bgPos = new Float32Array(N_BG_STARS * 3);
    const bgCol = new THREE.Color();
    const bgColArr = new Float32Array(N_BG_STARS * 3);
    for (let i = 0; i < N_BG_STARS; i++) {
      // Sphere-shell distribution far from the system (r ~ 700..1500)
      const u = rng() * 2 - 1;
      const theta = rng() * Math.PI * 2;
      const s = Math.sqrt(1 - u * u);
      const R = 700 + rng() * 800;
      bgPos[i * 3 + 0] = R * s * Math.cos(theta);
      bgPos[i * 3 + 1] = R * u * 0.4;        // flattened to a disk
      bgPos[i * 3 + 2] = R * s * Math.sin(theta);
      // Realistic stellar colour distribution: mostly cool reds/oranges,
      // some yellows, occasional blue
      const t = rng();
      if (t < 0.6)      bgCol.setHSL(0.04 + rng() * 0.08, 0.6, 0.62);
      else if (t < 0.9) bgCol.setHSL(0.12 + rng() * 0.05, 0.6, 0.70);
      else              bgCol.setHSL(0.6 + rng() * 0.08, 0.7, 0.82);
      bgColArr[i * 3 + 0] = bgCol.r;
      bgColArr[i * 3 + 1] = bgCol.g;
      bgColArr[i * 3 + 2] = bgCol.b;
    }
    bgGeom.setAttribute('position', new THREE.BufferAttribute(bgPos, 3));
    bgGeom.setAttribute('color',    new THREE.BufferAttribute(bgColArr, 3));
    const bgMat = new THREE.PointsMaterial({
      size: 2.4,
      vertexColors: true,
      sizeAttenuation: true,
      transparent: true,
      opacity: 1.0,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
    this.scene.add(new THREE.Points(bgGeom, bgMat));

    // Per-seed star: pick a type → mass, colour, size
    // Wide range so different focused stars give visibly different systems.
    const stellarType = rng();  // 0..1
    let starMass: number, starHot: string, starMid: string, starCool: string, starScale: number;
    // Per-seed stellar type drives the system look + the lifetime
    if (stellarType < 0.45) {
      // M dwarf: small, red, cool, lives forever
      starMass = 350 + rng() * 200;
      starHot = '#ffe2a8'; starMid = '#ff9858'; starCool = 'rgba(255,80,40,0)';
      starScale = 28;
      this.starMassMsun = 0.3 + rng() * 0.3;        // ~0.3-0.6 M☉
    } else if (stellarType < 0.85) {
      // G/K star (Sun-ish): medium, yellow, ~10 Gyr lifespan
      starMass = 700 + rng() * 600;
      starHot = '#fffae0'; starMid = '#ffcc70'; starCool = 'rgba(255,140,40,0)';
      starScale = 40;
      this.starMassMsun = 0.8 + rng() * 0.6;        // ~0.8-1.4 M☉
    } else {
      // O/B giant: large, blue-white, hot, dies in tens of Myr
      starMass = 1500 + rng() * 1200;
      starHot = '#f0faff'; starMid = '#a8d0ff'; starCool = 'rgba(70,140,255,0)';
      starScale = 65;
      this.starMassMsun = 8 + rng() * 22;           // ~8-30 M☉ → supernova
    }
    this.starBaseScale = starScale;
    this.starLifetime  = mainSeqLifetime(this.starMassMsun);    // Gyr
    this.starBirth     = 0.05 + rng() * 0.4;
    const N_PLANETS = 3 + Math.floor(rng() * 7);   // 3..9 planets per system

    // Central star
    this.starBody = { id: 'star', pos: [0, 0, 0], vel: [0, 0, 0], mass: starMass };
    this.starMesh = new THREE.Sprite(new THREE.SpriteMaterial({
      map: radialGlow(512, starHot, starMid, starCool),
      blending: THREE.AdditiveBlending, depthWrite: false, transparent: true
    }));
    this.starMesh.scale.setScalar(starScale);
    this.starMesh.userData = { type: 'star' };
    this.scene.add(this.starMesh);
    this.draggable.add(this.starMesh);
    const STAR_MASS = starMass;
    this.starMass0 = starMass;
    this.simPerYear = 2 * Math.PI * Math.sqrt((AU_SIM ** 3 * this.starMassMsun) / (G_SIM * starMass));
    this.innerPeriodSim = 2 * Math.PI * Math.sqrt(25 ** 3 / (G_SIM * starMass));

    // Planets
    for (let i = 0; i < N_PLANETS; i++) {
      const a = 25 + i * 22 + rng() * 8;     // semi-major axis
      const e = 0.02 + rng() * 0.18;
      const phase = rng() * Math.PI * 2;
      const r = a * (1 - e);
      const x = r * Math.cos(phase);
      const z = r * Math.sin(phase);
      // vis-viva at pericentre: v² = GM (2/r − 1/a). (This used to be half
      // that, which launched every planet at its apocentre on an accidental
      // e ≈ 0.5 ellipse two-thirds the intended size.)
      const v = Math.sqrt(G_SIM * STAR_MASS * (2 / r - 1 / a));
      // Integration step is set by the innermost planet's pericentre passage.
      if (i === 0) this.innerPeriodSim = 2 * Math.PI * Math.sqrt(a ** 3 / (G_SIM * STAR_MASS)) * Math.pow(1 - e, 1.5);
      const tx = -Math.sin(phase), tz = Math.cos(phase);
      const body: Body = {
        id: `p-${i}`,
        pos: [x, 0, z],
        vel: [tx * v, 0, tz * v],
        mass: 0.01 + rng() * 0.05
      };

      const radius = 1.0 + Math.pow(rng(), 1.6) * 4.5;
      const hue    = (rng() * 360);
      const planetCol = new THREE.Color().setHSL(hue / 360, 0.55, 0.6);

      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(radius, 48, 32),
        new THREE.MeshStandardMaterial({
          color: planetCol,
          roughness: 0.55,
          metalness: 0.0,
          emissive: planetCol.clone().multiplyScalar(0.22),
          transparent: true,
          opacity: 0
        })
      );
      mesh.userData = { type: 'planet', index: i };
      mesh.position.set(x, 0, z);
      this.scene.add(mesh);
      this.draggable.add(mesh);

      // Orbit trail
      const trailPositions = new Float32Array(TRAIL * 3);
      for (let k = 0; k < TRAIL; k++) {
        trailPositions[k * 3 + 0] = x;
        trailPositions[k * 3 + 1] = 0;
        trailPositions[k * 3 + 2] = z;
      }
      const tg = new THREE.BufferGeometry();
      tg.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3).setUsage(THREE.DynamicDrawUsage));
      const tm = new THREE.LineBasicMaterial({
        color: planetCol, transparent: true, opacity: 0.5,
        blending: THREE.AdditiveBlending, depthWrite: false
      });
      const trail = new THREE.Line(tg, tm);
      this.scene.add(trail);

      // Per-planet entanglement halo (additive sprite, child of mesh →
      // tracks the planet automatically). Visible only when the
      // entanglement toggle is on.
      const entHalo = new THREE.Sprite(new THREE.SpriteMaterial({
        map: radialGlow(256, 'rgba(0,0,0,0)', 'rgba(122,215,255,0.45)', 'rgba(122,215,255,0)'),
        color: 0x7ad7ff,
        blending: THREE.AdditiveBlending,
        depthWrite: false, transparent: true, opacity: 0
      }));
      entHalo.scale.setScalar(radius * 4.5);
      mesh.add(entHalo);

      // Soft atmosphere rim — a faint colorized halo so each planet pops
      // against black even when its lit crescent is thin or it's far out.
      const atmo = new THREE.Sprite(new THREE.SpriteMaterial({
        map: radialGlow(128, 'rgba(255,255,255,0.55)', 'rgba(160,190,255,0.22)', 'rgba(0,0,0,0)'),
        color: planetCol,
        blending: THREE.AdditiveBlending,
        depthWrite: false, transparent: true, opacity: 0
      }));
      atmo.scale.setScalar(radius * 2.9);
      (atmo as any).raycast = () => {};
      mesh.add(atmo);

      const pv: PlanetView = { body, mesh, trail, trailPositions, trailHead: 0, entHalo, atmo };

      // Saturn-style ring for one planet
      if (i === 3) {
        const ringGeom = new THREE.RingGeometry(radius * 1.4, radius * 2.1, 64);
        const ringMat = new THREE.MeshBasicMaterial({
          color: 0xddc090,
          side: THREE.DoubleSide,
          transparent: true, opacity: 0.7, depthWrite: false
        });
        const ring = new THREE.Mesh(ringGeom, ringMat);
        ring.rotation.x = Math.PI / 2.4;
        mesh.add(ring);
        pv.ring = ring;
      }

      this.planets.push(pv);
    }

    // ---- Asteroid belt ----
    // A ring of test particles in a gap between the mid planets, each on its
    // own slightly-eccentric Kepler orbit (vis-viva speeds). Integrated live
    // under the star's gravity, so dragging the star (or its death mass-drop)
    // visibly perturbs the whole belt.
    this.beltPx = new Float64Array(this.beltN); this.beltPz = new Float64Array(this.beltN);
    this.beltPy = new Float64Array(this.beltN);
    this.beltVx = new Float64Array(this.beltN); this.beltVz = new Float64Array(this.beltN);
    const beltPos = new Float32Array(this.beltN * 3);
    for (let i = 0; i < this.beltN; i++) {
      const a = 78 + rng() * 12;                    // belt band
      const e = rng() * 0.08;
      const ph = rng() * Math.PI * 2;
      const r = a * (1 - e);
      this.beltPx[i] = r * Math.cos(ph);
      this.beltPz[i] = r * Math.sin(ph);
      this.beltPy[i] = (rng() - 0.5) * 2.2;         // thin vertical scatter
      const v = Math.sqrt(G_SIM * STAR_MASS * (2 / r - 1 / a));     // vis-viva at pericentre
      this.beltVx[i] = -Math.sin(ph) * v;
      this.beltVz[i] =  Math.cos(ph) * v;
      beltPos[i * 3] = this.beltPx[i]; beltPos[i * 3 + 1] = this.beltPy[i]; beltPos[i * 3 + 2] = this.beltPz[i];
    }
    const beltGeom = new THREE.BufferGeometry();
    this.beltGeomPos = new THREE.BufferAttribute(beltPos, 3).setUsage(THREE.DynamicDrawUsage);
    beltGeom.setAttribute('position', this.beltGeomPos);
    this.beltPts = new THREE.Points(beltGeom, new THREE.PointsMaterial({
      color: 0xcbb89a, size: 0.7, sizeAttenuation: true,
      transparent: true, opacity: 0, depthWrite: false,
      blending: THREE.AdditiveBlending,
      map: radialGlow(32, '#fff6e8', '#a89377', 'rgba(0,0,0,0)')
    }));
    (this.beltPts as any).raycast = () => {};       // decorative — never picked
    this.scene.add(this.beltPts);

    // ---- Comets ----
    // Long-ellipse visitors starting at aphelion (vis-viva), so you watch them
    // fall in, whip around the star, and climb back out. Tail always points
    // away from the star and brightens/lengthens near perihelion.
    const N_COMETS = 3;
    const TAIL_SEGS = 22;
    for (let c = 0; c < N_COMETS; c++) {
      const a = 75 + rng() * 85;
      const e = 0.72 + rng() * 0.20;
      const orient = rng() * Math.PI * 2;
      const rAp = a * (1 + e);
      const px = rAp * Math.cos(orient), pz = rAp * Math.sin(orient);
      const v = Math.sqrt(G_SIM * STAR_MASS * (2 / rAp - 1 / a));
      const head = new THREE.Sprite(new THREE.SpriteMaterial({
        map: radialGlow(64, '#eaffff', '#9adcff', 'rgba(0,0,0,0)'),
        blending: THREE.AdditiveBlending, depthWrite: false,
        transparent: true, opacity: 0
      }));
      head.scale.setScalar(2.6);
      (head as any).raycast = () => {};
      head.position.set(px, 0, pz);
      this.scene.add(head);
      const tailPosArr = new Float32Array(TAIL_SEGS * 3);
      const tailColArr = new Float32Array(TAIL_SEGS * 3);
      const tg = new THREE.BufferGeometry();
      const tailPos = new THREE.BufferAttribute(tailPosArr, 3).setUsage(THREE.DynamicDrawUsage);
      const tailCol = new THREE.BufferAttribute(tailColArr, 3).setUsage(THREE.DynamicDrawUsage);
      tg.setAttribute('position', tailPos);
      tg.setAttribute('color', tailCol);
      const tail = new THREE.Line(tg, new THREE.LineBasicMaterial({
        vertexColors: true, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false
      }));
      (tail as any).raycast = () => {};
      this.scene.add(tail);
      this.comets.push({
        px, py: (rng() - 0.5) * 6, pz,
        vx: -Math.sin(orient) * v, vy: 0, vz: Math.cos(orient) * v,
        head, tail, tailPos, tailCol
      });
    }

    // Lighting — bright point at the star plus modest ambient so the
    // dark side of each planet stays visible (not pitch-black). The
    // ACES tone mapper in App.ts compresses the bright end so cranking
    // intensity doesn't blow out the lit hemisphere.
    this.starLight = new THREE.PointLight(0xfff2c8, 34, 4000, 0.55);
    this.starLight.position.set(0, 0, 0);
    this.scene.add(this.starLight);
    this.scene.add(new THREE.AmbientLight(0x2a3140, 0.95));

    // Entanglement field — dipolar field lines
    const lineCount = 24;
    const segs = 24;
    const positions = new Float32Array(lineCount * (segs - 1) * 6);
    for (let l = 0; l < lineCount; l++) {
      const phi = (l / lineCount) * Math.PI * 2;
      for (let s = 0; s < segs - 1; s++) {
        const t1 = s / segs, t2 = (s + 1) / segs;
        const r1 = 30 + t1 * 220;
        const r2 = 30 + t2 * 220;
        const y1 = Math.sin(t1 * Math.PI) * 30;
        const y2 = Math.sin(t2 * Math.PI) * 30;
        const off = (l * (segs - 1) + s) * 6;
        positions[off + 0] = r1 * Math.cos(phi);
        positions[off + 1] = y1;
        positions[off + 2] = r1 * Math.sin(phi);
        positions[off + 3] = r2 * Math.cos(phi);
        positions[off + 4] = y2;
        positions[off + 5] = r2 * Math.sin(phi);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const m = new THREE.LineBasicMaterial({
      color: 0x7ad7ff, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false
    });
    this.fieldLines = new THREE.LineSegments(g, m);
    // Parent the entanglement network to a group that tracks the star,
    // so dragging the star also moves its field lines.
    this.entGroup = new THREE.Group();
    this.entGroup.add(this.fieldLines);
    this.scene.add(this.entGroup);
    this.scene.add(this.telegrapher.group);
    this.scene.add(this.photons.group);
  }

  update(ctx: RegimeContext, dt: number): void {
    // Orbits run at the speed control's literal rate: at "1 yr/s" a planet at
    // 1 AU around a 1 M☉ star circles once per second. ctx.rate is seconds
    // of simulated time per wall-second.
    const yrsWanted = Math.abs(ctx.rate) / SECONDS_PER_YEAR;
    this.rateCapped = yrsWanted > MAX_YEARS_PER_SEC * 1.0001;
    this.yearsPerSec = Math.min(yrsWanted, MAX_YEARS_PER_SEC) * Math.sign(ctx.rate || 1);
    const orbDt = this.yearsPerSec * this.simPerYear * ctx.dtWall;
    // Photons and wavefronts are effects, not orbits: they keep the compressed
    // visual rate so they stay watchable at every preset.
    const visDt = visualRatePerWall(ctx.rate) * ctx.dtWall * Math.sign(ctx.rate || 1);
    this.time += visDt;
    this.wallTime += ctx.dtWall;
    // Leapfrog step: at most 1/60 of the innermost orbital period.
    const sub = Math.min(240, Math.max(1, Math.ceil(Math.abs(orbDt) / (this.innerPeriodSim / 60))));
    const dtSim = orbDt / sub;
    void dt;
    const bodies: Body[] = [this.starBody, ...this.planets.map(p => p.body)];
    for (let s = 0; s < sub; s++) {
      stepLeapfrog(bodies, dtSim, (i, all) => accelOnNewton(i, all, G_SIM));
      // Trails are sampled by distance travelled, inside the substeps: a
      // point every ~1/160 of an orbit. Sampling once per frame drew a
      // jagged polygon whenever a planet covered a large arc in one frame.
      for (const pv of this.planets) {
        const tp = pv.trailPositions, o = (TRAIL - 1) * 3, b = pv.body.pos, st = this.starBody.pos;
        const dx = b[0] - tp[o], dy = b[1] - tp[o + 1], dz = b[2] - tp[o + 2];
        const r = Math.hypot(b[0] - st[0], b[1] - st[1], b[2] - st[2]);
        const step = Math.max(0.2, r * (2 * Math.PI / 160));
        if (dx * dx + dy * dy + dz * dz >= step * step) {
          tp.copyWithin(0, 3, TRAIL * 3);
          tp[o] = b[0]; tp[o + 1] = b[1]; tp[o + 2] = b[2];
        }
      }
    }

    // Belt + comets: test particles under the star's live two-body pull
    // (kick-drift at the same substep). Star-only gravity — planet tugs are
    // negligible at this fidelity — so 900+ particles stay cheap and stable.
    {
      const sx = this.starBody.pos[0], sy = this.starBody.pos[1], sz = this.starBody.pos[2];
      const GM = G_SIM * this.starBody.mass;
      for (let s = 0; s < sub; s++) {
        for (let i = 0; i < this.beltN; i++) {
          const dx = this.beltPx[i] - sx, dz = this.beltPz[i] - sz;
          const r2 = dx * dx + dz * dz + 4;
          const inv = 1 / Math.sqrt(r2), k = -GM * inv * inv * inv;
          this.beltVx[i] += dtSim * k * dx; this.beltVz[i] += dtSim * k * dz;
          this.beltPx[i] += dtSim * this.beltVx[i]; this.beltPz[i] += dtSim * this.beltVz[i];
        }
        for (const cm of this.comets) {
          const dx = cm.px - sx, dy = cm.py - sy, dz = cm.pz - sz;
          const r2 = dx * dx + dy * dy + dz * dz + 4;
          const inv = 1 / Math.sqrt(r2), k = -GM * inv * inv * inv;
          cm.vx += dtSim * k * dx; cm.vy += dtSim * k * dy; cm.vz += dtSim * k * dz;
          cm.px += dtSim * cm.vx; cm.py += dtSim * cm.vy; cm.pz += dtSim * cm.vz;
        }
      }
    }

    // Update visuals
    this.starMesh.position.set(this.starBody.pos[0], this.starBody.pos[1], this.starBody.pos[2]);
    this.starLight.position.copy(this.starMesh.position);

    // Cosmic-time evolution: planets form ~hundreds of Myr after the star
    // ignites. Fade them in from t = 0.2 Gyr (pre-planet, just star+
    // accretion disk feel) to t = 0.8 Gyr (fully formed).
    const sysAlpha = Math.min(1, Math.max(0, (ctx.time - 0.2) / 0.6));

    // Belt + comet visuals. Tail: straight anti-sunward ray (radiation
    // pressure direction), brightness and length rising sharply near
    // perihelion (∝ 1/r) — additive color fade to black = soft alpha.
    {
      const arr = this.beltGeomPos.array as Float32Array;
      for (let i = 0; i < this.beltN; i++) {
        arr[i * 3] = this.beltPx[i]; arr[i * 3 + 1] = this.beltPy[i]; arr[i * 3 + 2] = this.beltPz[i];
      }
      this.beltGeomPos.needsUpdate = true;
      (this.beltPts.material as THREE.PointsMaterial).opacity = 0.55 * sysAlpha;

      const sx = this.starBody.pos[0], sy = this.starBody.pos[1], sz = this.starBody.pos[2];
      for (const cm of this.comets) {
        cm.head.position.set(cm.px, cm.py, cm.pz);
        (cm.head.material as THREE.SpriteMaterial).opacity = 0.9 * sysAlpha;
        const dx = cm.px - sx, dy = cm.py - sy, dz = cm.pz - sz;
        const r = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-3;
        const ux = dx / r, uy = dy / r, uz = dz / r;
        const L = Math.min(44, Math.max(3, 1500 / r));      // long near the star
        const glow = Math.min(1, 42 / r + 0.15);            // bright near the star
        const segs = cm.tailPos.count;
        const tp = cm.tailPos.array as Float32Array;
        const tc = cm.tailCol.array as Float32Array;
        for (let k = 0; k < segs; k++) {
          const f = k / (segs - 1);
          tp[k * 3]     = cm.px + ux * L * f;
          tp[k * 3 + 1] = cm.py + uy * L * f;
          tp[k * 3 + 2] = cm.pz + uz * L * f;
          const fade = (1 - f) * (1 - f) * glow;            // bright at head → black at tip
          tc[k * 3]     = 0.55 * fade;
          tc[k * 3 + 1] = 0.80 * fade;
          tc[k * 3 + 2] = 1.00 * fade;
        }
        cm.tailPos.needsUpdate = true;
        cm.tailCol.needsUpdate = true;
        (cm.tail.material as THREE.LineBasicMaterial).opacity = sysAlpha;
      }
    }

    // -------- Stellar lifecycle --------
    // The system's central star ages on the cosmic clock. Below ~85 % of
    // its main-sequence lifetime it looks like itself. From 85 → 100 %
    // it reddens and bloats (subgiant → red giant). At t > lifetime it
    // either supernovas into a black hole (for >8 M☉) or fades into a
    // white dwarf. Planets feel the new lower mass after the death.
    const starAge  = ctx.time - this.starBirth;
    const lifeFrac = starAge / this.starLifetime;
    const starMat  = this.starMesh.material as THREE.SpriteMaterial;
    if (!this.starDied) {
      if (lifeFrac < 0.85) {
        // Main sequence — stable look
        this.starMesh.scale.setScalar(this.starBaseScale);
        starMat.color.setRGB(1, 1, 1);
        starMat.opacity = 1;
      } else if (lifeFrac < 1.0) {
        // Subgiant → red giant: bloat and redden, but keep it below
        // the old HDR-red level that made slow day/year views look stuck.
        const x = (lifeFrac - 0.85) / 0.15;
        const scale = this.starBaseScale * (1 + 1.7 * x);
        this.starMesh.scale.setScalar(scale);
        starMat.color.setRGB(1.05, 0.48 - 0.16 * x, 0.30 - 0.12 * x);
      } else {
        // Death event fires once
        this.starDied = true;
        this.killStar();
      }
    } else if (this.remnant) {
      // BH remnant — slowly grows its accretion disk visually
      this.remnant.tick(this.time);
      // q-field shell needs per-frame uniforms (BH centre + camera pos)
      this.remnant.syncQField(this.remnant.position, this.camera.position);
    }
    for (let i = 0; i < this.planets.length; i++) {
      const pv = this.planets[i];
      const m = pv.mesh.material as THREE.MeshStandardMaterial;
      m.opacity = sysAlpha;
      if (pv.atmo) (pv.atmo.material as THREE.SpriteMaterial).opacity = 0.16 * sysAlpha;
      if (pv.ring) {
        const rm = pv.ring.material as THREE.MeshBasicMaterial;
        rm.opacity = 0.7 * sysAlpha;
      }
      // Orbit trail also fades in
      (pv.trail.material as THREE.LineBasicMaterial).opacity = 0.55 * sysAlpha;
      // Planet halo — only when entanglement toggle is on
      const haloMat = pv.entHalo.material as THREE.SpriteMaterial;
      haloMat.opacity = ctx.entanglementOn
        ? 0.4 * sysAlpha * (0.85 + 0.15 * Math.sin(this.wallTime * 1.0 + i * 0.6))
        : 0;
    }
    for (const pv of this.planets) {
      pv.mesh.position.set(pv.body.pos[0], pv.body.pos[1], pv.body.pos[2]);
      if (pv.ring) pv.ring.rotation.z += visDt * 0.1;
      const attr = pv.trail.geometry.attributes.position as THREE.BufferAttribute;
      attr.needsUpdate = true;
    }

    // Camera owned by OrbitControls.
    this.fieldOpacity += ((ctx.entanglementOn ? 0.7 : 0) - this.fieldOpacity) * Math.min(1, ctx.dtWall * 4);
    (this.fieldLines.material as THREE.LineBasicMaterial).opacity = this.fieldOpacity;
    // Field tracks the star so it updates when you drag the star around
    this.entGroup.position.copy(this.starMesh.position);
    this.entGroup.rotation.y += ctx.dtWall * 0.1;
    this.entGroup.visible = this.fieldOpacity > 0.01;

    this.telegrapher.update(visDt);

    // Photons — real particles emitted by the star and propagating at sim-c.
    // Emit only while the star is alive; after a BH remnant forms, existing
    // photons can fall through the remnant but the dead star no longer glows.
    const starPos = new THREE.Vector3(this.starBody.pos[0], this.starBody.pos[1], this.starBody.pos[2]);
    if (!this.starDied) {
      this.photons.emit(starPos, 50, ctx.dtWall);
      this.photons.emit(starPos, 0.4, visDt);
    }
    const absorbers = this.planets.map(pv => ({
      pos: new THREE.Vector3(pv.body.pos[0], pv.body.pos[1], pv.body.pos[2]),
      radius: 14
    }));
    if (this.remnant) absorbers.push({ pos: this.remnant.position.clone(), radius: 20 });
    this.photons.update(visDt, starPos, absorbers);
  }

  // Star ran out of main-sequence fuel. Massive → core-collapse SN
  // leaves a stellar BH at the centre + a telegrapher ringdown that
  // engulfs the inner planets. Low-mass → planetary nebula + a small
  // bluish white-dwarf sprite. Either way the central gravitating mass
  // drops to ~30 % of the original, so planet orbits widen.
  private killStar() {
    const isSupernova = this.starMassMsun >= SUPERNOVA_MASS;
    const starMat = this.starMesh.material as THREE.SpriteMaterial;
    // Fade the original star sprite away
    starMat.opacity = 0;
    this.starMesh.visible = false;
    // Dead star no longer glows — hide its photon field (folded in from the
    // former SystemRuntimePatch "tone down death remnants").
    this.photons.setVisible(false);
    // Telegrapher ringdown — visible at slow-mo as the death blast
    this.telegrapher.emit(
      new THREE.Vector3(this.starBody.pos[0], this.starBody.pos[1], this.starBody.pos[2]),
      400, isSupernova ? 1.6 : 0.7
    );
    if (isSupernova) {
      // Spawn a proper BH at the star's position. Kept smaller so it reads
      // as a remnant, not a huge red substitute for the dead star.
      this.remnant = new BlackHole({
        radius: 1.1, diskInner: 2.4, diskOuter: 5.2,
        diskTilt: 0.45,
        hot: new THREE.Color(1, 0.95, 0.85),
        mid: new THREE.Color(0.9, 0.42, 0.22),
        cool: new THREE.Color('#7ad7ff')
      });
      this.remnant.position.set(this.starBody.pos[0], this.starBody.pos[1], this.starBody.pos[2]);
      this.scene.add(this.remnant);
      // Keep the remnant small so it reads as a stellar BH, not a star
      // substitute (folded in from SystemRuntimePatch).
      this.remnant.scale.setScalar(0.5);
      // A black-hole remnant should not leave a bright red point light.
      this.starLight.intensity = 1.2;
      this.starLight.color.set(0x304050);
    } else {
      // White-dwarf sprite at 1/8 the scale, bluish-white
      const wd = new THREE.Sprite(new THREE.SpriteMaterial({
        map: radialGlow(256, '#ddeeff', '#88aaff', 'rgba(40,80,180,0)'),
        color: 0xddeeff,
        blending: THREE.AdditiveBlending,
        depthWrite: false, transparent: true
      }));
      wd.scale.setScalar(this.starBaseScale * 0.22);
      wd.position.set(this.starBody.pos[0], this.starBody.pos[1], this.starBody.pos[2]);
      this.scene.add(wd);
      // Toned-down post-death lighting (folded in from SystemRuntimePatch) —
      // the faint white-dwarf sprite carries the light, not the point lamp.
      this.starLight.intensity = 1.2;
      this.starLight.color.set(0x304050);
    }
    // Drop the gravitating mass so planets feel a weaker pull and drift
    this.starBody.mass *= 0.30;
  }

  bloomStrength(_ctx: RegimeContext): number {
    return 0.4;
  }

  lensSources(): { worldPos: THREE.Vector3; radius: number }[] {
    if (!this.remnant) return [];
    const cam = this.camera.position;
    const dist = this.remnant.position.distanceTo(cam) + 1e-3;
    const ndcR = Math.min(0.11, 2.6 / dist);
    return [{ worldPos: this.remnant.position, radius: ndcR }];
  }

  /** Shown in the HUD when the orbital rate is held below the speed control. */
  hudNote(): string {
    return this.rateCapped ? ` · orbits held at ${MAX_YEARS_PER_SEC} yr/s` : '';
  }

  hoverInfo(intersection: THREE.Intersection): HoverInfo | null {
    const ud = intersection.object.userData;
    const msun = this.starMassMsun * (this.starBody.mass / this.starMass0);
    const rateRow = { k: 'orbital rate', v: this.yearsPerSec === 0 ? 'paused'
      : `${Math.abs(this.yearsPerSec) < 0.01 ? Math.abs(this.yearsPerSec).toExponential(1) : Math.abs(this.yearsPerSec).toPrecision(3)} yr per second${this.rateCapped ? ' (held)' : ''}` };
    if (ud?.type === 'planet') {
      const b = this.planets[ud.index as number].body, st = this.starBody;
      const rx = b.pos[0] - st.pos[0], ry = b.pos[1] - st.pos[1], rz = b.pos[2] - st.pos[2];
      const vx = b.vel[0] - st.vel[0], vy = b.vel[1] - st.vel[1], vz = b.vel[2] - st.vel[2];
      const r = Math.hypot(rx, ry, rz), v2 = vx * vx + vy * vy + vz * vz;
      const inv = 2 / r - v2 / (G_SIM * st.mass);              // vis-viva: 1/a
      if (!(inv > 0)) return { title: 'Planet · unbound', rows: [{ k: 'distance', v: `${(r / AU_SIM).toFixed(2)} AU` }, rateRow] };
      const aAU = 1 / inv / AU_SIM, P = Math.sqrt(aAU ** 3 / Math.max(msun, 1e-6));
      const rows = [
        { k: 'semi-major axis', v: `${aAU.toFixed(2)} AU` },
        { k: 'distance now', v: `${(r / AU_SIM).toFixed(2)} AU` },
        { k: 'period', v: `${P < 10 ? P.toFixed(2) : P.toFixed(1)} yr` },
        rateRow,
      ];
      if (this.yearsPerSec !== 0) {
        const sec = P / Math.abs(this.yearsPerSec);
        rows.push({ k: 'one orbit on screen', v: sec < 120 ? `${sec.toPrecision(3)} s` : sec < 7200 ? `${(sec / 60).toPrecision(3)} min` : `${(sec / 3600).toPrecision(3)} h` });
      }
      return { title: `Planet ${Number(ud.index) + 1}`, rows, note: 'Period from Kepler\'s third law, P² = a³/M. Gravity here is Newtonian by the paper\'s carrier rule. Drag to a new distance and it is set down on the circular orbit there, v² = GM/r. Planet sizes are not to scale.' };
    }
    if (ud?.type === 'star') {
      return { title: 'Star', rows: [{ k: 'mass', v: `${msun.toFixed(2)} M☉` }, { k: 'main-sequence life', v: `${this.starLifetime < 1 ? (this.starLifetime * 1000).toFixed(0) + ' Myr' : this.starLifetime.toFixed(1) + ' Gyr'}` }, rateRow],
        note: 'Drag to move. Distances are to scale at 1 AU = 29 scene units; the star and planets are drawn far larger than life.' };
    }
    return null;
  }

  pick(intersection: THREE.Intersection): DragTarget | null {
    const obj = intersection.object;
    const ud  = obj.userData;
    if (ud?.type === 'planet') {
      const pv = this.planets[ud.index as number];
      // The orbit's sense and plane before the grab: L = r × v about the star.
      const st = this.starBody, b = pv.body;
      const r0 = [b.pos[0] - st.pos[0], b.pos[1] - st.pos[1], b.pos[2] - st.pos[2]];
      const v0 = [b.vel[0] - st.vel[0], b.vel[1] - st.vel[1], b.vel[2] - st.vel[2]];
      const L = new THREE.Vector3(r0[1] * v0[2] - r0[2] * v0[1], r0[2] * v0[0] - r0[0] * v0[2], r0[0] * v0[1] - r0[1] * v0[0]);
      if (L.lengthSq() < 1e-12) L.set(0, -1, 0); else L.normalize();
      let moved = false;
      return {
        id: pv.body.id,
        object: obj,
        worldPos: new THREE.Vector3().copy(obj.position),
        onDragMove: (p) => {
          pv.body.pos[0] = p.x; pv.body.pos[1] = p.y; pv.body.pos[2] = p.z;
          pv.body.fixed = true;
          moved = true;
        },
        onDragEnd: () => {
          pv.body.fixed = false;
          if (!moved) return;            // held but never moved: orbit untouched
          // Set the planet down on the circular orbit at its new distance,
          // v² = GM/r, circling the same way as before. Released at rest it
          // would have no angular momentum and fall straight into the star.
          const rv = new THREE.Vector3(b.pos[0] - st.pos[0], b.pos[1] - st.pos[1], b.pos[2] - st.pos[2]);
          const r = Math.max(rv.length(), 1e-3);
          const t = new THREE.Vector3().crossVectors(L, rv);
          if (t.lengthSq() < 1e-9 * r * r) t.crossVectors(new THREE.Vector3(1, 0, 0), rv);   // dropped on the orbit's axis
          t.normalize().multiplyScalar(Math.sqrt(G_SIM * st.mass / r));
          b.vel[0] = st.vel[0] + t.x; b.vel[1] = st.vel[1] + t.y; b.vel[2] = st.vel[2] + t.z;
          // Keep the integrator's step fine enough if this is now the innermost orbit.
          const rStep = Math.max(r, 4);
          this.innerPeriodSim = Math.min(this.innerPeriodSim, 2 * Math.PI * Math.sqrt(rStep ** 3 / (G_SIM * st.mass)));
          this.telegrapher.emit(
            new THREE.Vector3(pv.body.pos[0], pv.body.pos[1], pv.body.pos[2]),
            400, 0.7
          );
        }
      };
    }
    if (ud?.type === 'star') {
      return {
        id: 'star',
        object: obj,
        worldPos: new THREE.Vector3().copy(obj.position),
        onDragMove: (p) => {
          this.starBody.pos[0] = p.x; this.starBody.pos[1] = p.y; this.starBody.pos[2] = p.z;
          this.starBody.fixed = true;
        },
        onDragEnd: (v) => {
          this.starBody.fixed = false;
          this.starBody.vel[0] = v.x; this.starBody.vel[1] = v.y; this.starBody.vel[2] = v.z;
          this.telegrapher.emit(
            new THREE.Vector3(this.starBody.pos[0], this.starBody.pos[1], this.starBody.pos[2]),
            500, 1.0
          );
        }
      };
    }
    return null;
  }
}
