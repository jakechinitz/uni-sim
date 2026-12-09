// Stellar lifecycle physics — shared by GalaxyRegime (each of 3500 stars
// gets a mass + lifetime + death channel) and SystemRegime (the focused
// star inside that galaxy). Cosmic time is the global clock; both regimes
// compute death events from the same formulas so they stay roughly
// consistent if you zoom in and out across a death.

// Salpeter IMF: dN/dM ∝ M^-2.35. Inverse-CDF sample.
export function imfSample(rng: () => number, mMin = 0.15, mMax = 50): number {
  const a = 1.35;
  const u = rng();
  const A = Math.pow(mMin, -a) - (Math.pow(mMin, -a) - Math.pow(mMax, -a)) * u;
  return Math.pow(A, -1 / a);
}

// Approximate main-sequence lifetime in Gyr. Sun (~1 M☉) ≈ 10 Gyr,
// 8 M☉ ≈ 55 Myr, 20 M☉ ≈ 5 Myr.
export function mainSeqLifetime(massMsun: number): number {
  return 10 * Math.pow(massMsun, -2.5);
}

// Death channel: core-collapse supernova (→ stellar BH) above this mass,
// otherwise planetary nebula + white-dwarf cooling.
export const SUPERNOVA_MASS = 8;        // M☉

// ---------------------------------------------------------------------------
// What a star looks like, from its mass. Standard stellar relations; none of
// this is specific to the paper.

/** Main-sequence luminosity in L☉: the piecewise mass–luminosity relation. */
export function msLuminosity(m: number): number {
  if (m < 0.43) return 0.23 * Math.pow(m, 2.3);
  if (m < 2) return Math.pow(m, 4);
  if (m < 55) return 1.4 * Math.pow(m, 3.5);
  return 32000 * m;
}

/** Main-sequence radius in R☉. */
export function msRadius(m: number): number {
  return m < 1 ? Math.pow(m, 0.8) : Math.pow(m, 0.57);
}

/** Effective temperature in K, from L = 4πR²σT⁴ (Sun = 5772 K). */
export function effTemp(lum: number, radius: number): number {
  return 5772 * Math.pow(lum / (radius * radius), 0.25);
}

/** Colour of a blackbody at temperature T, as linear RGB with the largest
 *  channel at 1. Standard fit to the Planckian locus (valid 1000–40000 K). */
export function blackbodyRGB(T: number): [number, number, number] {
  const t = Math.min(400, Math.max(10, T / 100));
  let r: number, g: number, b: number;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  const lin = (v: number) => Math.pow(Math.min(255, Math.max(0, v)) / 255, 2.2);   // sRGB → linear
  return [lin(r), lin(g), lin(b)];
}

// Star-formation history: when each star ignites. An exponentially declining
// rate, SFR ∝ e^{−t/τ}, from SFH_START on. This is an assumed input, chosen so
// the galaxy keeps forming stars to the present as real disk galaxies do. A
// single early burst would leave nothing but red dwarfs today.
export const SFH_TAU = 8;        // Gyr
export const SFH_START = 0.3;    // Gyr
export const SFH_END = 24;       // Gyr
export function sfhSample(u: number): number {
  const a = Math.exp(-SFH_START / SFH_TAU), b = Math.exp(-SFH_END / SFH_TAU);
  return -SFH_TAU * Math.log(a - u * (a - b));
}

/** Fraction of all stars formed per Gyr at cosmic time t (the same history sfhSample draws from). */
export function sfhRate(tGyr: number): number {
  if (tGyr < SFH_START || tGyr > SFH_END) return 0;
  return Math.exp(-tGyr / SFH_TAU) / (SFH_TAU * (Math.exp(-SFH_START / SFH_TAU) - Math.exp(-SFH_END / SFH_TAU)));
}

// ---------------------------------------------------------------------------
// Light of a whole stellar population, by age.
//
// A simulation particle stands for millions of stars formed together, so the
// light it gives off is the sum over all of them: the Salpeter mass
// distribution, each star at its luminosity and blackbody colour, with every
// star whose lifetime is shorter than the age removed and those in their last
// 15 % of life counted as red giants. This uses only the relations above; no
// extra fit. A young population is bright and blue because its massive stars
// are still alive; it fades and reddens as they die.

export interface PopulationLight {
  /** log10(age / Gyr) of the first entry, and the step between entries. */
  log0: number; step: number; n: number;
  /** Luminosity per unit of mass formed (L☉ / M☉), and the colour (linear RGB, largest channel 1). */
  L: Float32Array; rgb: Float32Array;
}

export function buildPopulationLight(giantGain: number, giantRGB: [number, number, number], mMin = 0.15, mMax = 50): PopulationLight {
  const log0 = -3, step = 0.1, n = 45;                       // 1 Myr … 25 Gyr
  const L = new Float32Array(n), rgb = new Float32Array(n * 3);
  const NM = 400, dln = Math.log(mMax / mMin) / NM;
  // per-mass quantities, once
  const ms = new Float64Array(NM), wN = new Float64Array(NM), lum = new Float64Array(NM), life = new Float64Array(NM), col = new Float64Array(NM * 3);
  let massFormed = 0;
  for (let k = 0; k < NM; k++) {
    const m = mMin * Math.exp((k + 0.5) * dln);
    ms[k] = m; wN[k] = Math.pow(m, -1.35) * dln;             // dN = m^-2.35 dm
    lum[k] = msLuminosity(m); life[k] = mainSeqLifetime(m);
    const c = blackbodyRGB(effTemp(lum[k], msRadius(m)));
    col[k * 3] = c[0]; col[k * 3 + 1] = c[1]; col[k * 3 + 2] = c[2];
    massFormed += m * wN[k];
  }
  for (let a = 0; a < n; a++) {
    const t = Math.pow(10, log0 + a * step);
    let sl = 0, sr = 0, sg = 0, sb = 0;
    for (let k = 0; k < NM; k++) {
      const frac = t / life[k];
      if (frac >= 1) continue;                               // already dead
      let l = lum[k], r = col[k * 3], g = col[k * 3 + 1], b = col[k * 3 + 2];
      if (frac > 0.85) {                                     // red-giant phase
        const x = (frac - 0.85) / 0.15;
        l *= Math.pow(giantGain, x);
        r += (giantRGB[0] - r) * x; g += (giantRGB[1] - g) * x; b += (giantRGB[2] - b) * x;
      }
      const w = l * wN[k];
      sl += w; sr += w * r; sg += w * g; sb += w * b;
    }
    L[a] = sl / massFormed;
    const mx = Math.max(sr, sg, sb, 1e-30);
    rgb[a * 3] = sr / mx; rgb[a * 3 + 1] = sg / mx; rgb[a * 3 + 2] = sb / mx;
  }
  return { log0, step, n, L, rgb };
}

/** Fraction of the eventual stellar mass not yet formed at cosmic time t: the gas still available. */
export function sfhUnformed(tGyr: number): number {
  const a = Math.exp(-SFH_START / SFH_TAU), b = Math.exp(-SFH_END / SFH_TAU);
  if (tGyr <= SFH_START) return 1;
  if (tGyr >= SFH_END) return 0;
  return (Math.exp(-tGyr / SFH_TAU) - b) / (a - b);
}
