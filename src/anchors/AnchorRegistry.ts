// Registry of available anchor scenes. The UI dropdown is built from this
// list — adding a new anchor is one entry here plus a class file.
//
// Ordering reflects the paper-design review tiers (1 = highest payoff for
// readers). The dropdown renders them in this order grouped by tier.

import { Anchor, AnchorMeta } from './Anchor';
import { SubstrateResponseAnchor } from './SubstrateResponse';
import { BHFormationAnchor } from './BHFormation';
import { RARTransitionAnchor } from './RARTransition';
import { LensingAnchor } from './Lensing';
import { HorizonInformationAnchor } from './HorizonInformation';
import { CosmologicalActivationAnchor } from './CosmologicalActivation';
import { TelegrapherWavepacketAnchor } from './TelegrapherWavepacket';
import { BHMergerAnchor } from './BHMerger';
import { GalaxyPairAnchor } from './GalaxyPair';

export interface AnchorEntry {
  meta: AnchorMeta;
  build: (aspect: number) => Anchor;
}

// Ordered by paper-design-review priority (tier 1 first). Each entry
// is independent — adding another anchor is one import + one entry.
export const ANCHORS: AnchorEntry[] = [
  {
    meta: {
      id: 'galaxy-pair',
      title: 'Two galaxies · pull them together',
      paperRef: 'App. O.3, §15',
      blurb:
        'Two galaxies, far enough apart that each barely feels the other. ' +
        'Each has its own stars and its own retained stock, seeded on the ' +
        'response law. Drag one by its black hole toward the other (Shift ' +
        'lifts it) and let go: tides, bridges, tails and the merger follow ' +
        'from gravity alone.',
      tier: 1
    },
    build: (aspect) => new GalaxyPairAnchor(aspect)
  },
  {
    meta: {
      id: 'bh-formation',
      title: 'BH formation as saturation boundary',
      paperRef: '§11, §21',
      blurb:
        'A dust cloud collapses. The substrate capacity q is drained at ' +
        'the centre. When q → 0 a horizon SHELL forms — paper §21: the ' +
        'manifold ends at q=0, no singular centre is drawn inside. ' +
        'Distinctive paper claim — the BH is a saturation surface, not ' +
        'a point of infinite density.',
      tier: 1
    },
    build: (aspect) => new BHFormationAnchor(aspect)
  },
  {
    meta: {
      id: 'substrate-response',
      title: 'Substrate causal response',
      paperRef: '§11, §17',
      blurb:
        'Empty vacuum (q ≈ 1 everywhere). A defect is dropped at the ' +
        'centre; the capacity field reacts and the disturbance propagates ' +
        'outward at exactly the lattice speed of light (D/τ₀ = c²), then ' +
        'settles into the static weak-field profile q(r) = 1 − r_s/r. ' +
        'Same telegrapher engine as the main SUBSTRATE regime, isolated ' +
        'so the wavefront is the only thing on screen.',
      tier: 1
    },
    build: (aspect) => new SubstrateResponseAnchor(aspect)
  },
  {
    meta: {
      id: 'telegrapher-wavepacket',
      title: 'Telegrapher wavepacket · dispersion-free at c',
      paperRef: '§17',
      blurb:
        'A Gaussian wavepacket in (q, Π) launched across an empty 28³ ' +
        "lattice. Paper's D/τ₀ = c² guarantees coherent propagation at " +
        'exactly the speed of light with no spreading. Companion to the ' +
        'substrate-response anchor: this one shows the substrate as a ' +
        'carrier, not a responder.',
      tier: 1
    },
    build: (aspect) => new TelegrapherWavepacketAnchor(aspect)
  },
  {
    meta: {
      id: 'bh-merger',
      title: 'BH–BH inspiral + ringdown',
      paperRef: '§17, §21',
      blurb:
        'Two equal-mass SMBHs spiral inward, merge into one saturation ' +
        'surface, and emit a telegrapher ringdown shell at lattice-c — ' +
        "the paper's substrate analogue of gravitational-wave emission. " +
        'Inspiral rate follows Peters-Mathews r ∝ (t_merge - t)^{1/4} ' +
        'phenomenology.',
      tier: 2
    },
    build: (aspect) => new BHMergerAnchor(aspect)
  },
  {
    meta: {
      id: 'rar-transition',
      title: 'Galactic RAR transition · flat rotation',
      paperRef: '§15',
      blurb:
        'A central baryonic mass with 9 test stars at radii spanning ' +
        'deep-Newton (inner) to deep-MOND (outer). Cool stars follow the ' +
        "paper's exponential RAR; warm ghost stars use Newton only. The " +
        'ghosts drift behind at large r — flat rotation curves without ' +
        'dark matter, from one paper formula with no per-galaxy fits.',
      tier: 1
    },
    build: (aspect) => new RARTransitionAnchor(aspect)
  },
  {
    meta: {
      id: 'lensing-no-slip',
      title: 'Lensing · no-slip consistency',
      paperRef: '§16',
      blurb:
        'Paper §16: scalar entanglement sector has no anisotropic stress, ' +
        'so Φ_lens = Ψ — the same effective potential that drives orbits ' +
        'bends light. A single SMBH against a grid of background sources; ' +
        'the screen-space lens pass deflects pixels around the BH at the ' +
        'Schwarzschild apparent angular size.',
      tier: 1
    },
    build: (aspect) => new LensingAnchor(aspect)
  },
  {
    meta: {
      id: 'horizon-information',
      title: 'Horizon information · scramble + leak',
      paperRef: '§21, App. B',
      blurb:
        'A structured payload falls into a BH. It gets stretched at the ' +
        'photon ring, ingested into horizon channels (ln 2 per face), then ' +
        'slowly leaks back out as Hawking emission in shuffled order. ' +
        "Cartoon of the paper's information-preserving thermal-looking " +
        'leakage.',
      tier: 2
    },
    build: (aspect) => new HorizonInformationAnchor(aspect)
  },
  {
    meta: {
      id: 'cosmological-activation',
      title: 'Cosmological activation · Hubble tension',
      paperRef: '§19',
      blurb:
        'A history rail of cosmic epochs on a log time axis. Violet: the ' +
        'trace switch χ = ρ_m/(ρ_m + ρ_r), zero in pure radiation ' +
        '(T^μ_μ = 0) and rising to 1 once matter dominates. Orange: the ' +
        'early pulse that this switch wakes, peaking near equality ' +
        '(z ≈ 3400) at 1.8 % of the energy budget and then fading. Both ' +
        'curves are computed from the integrated background; the pulse ' +
        'is drawn normalised to its peak.',
      tier: 2
    },
    build: (aspect) => new CosmologicalActivationAnchor(aspect)
  }
];
