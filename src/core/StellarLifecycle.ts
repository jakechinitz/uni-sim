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
