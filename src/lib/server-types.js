/**
 * Server Type Selection Utilities
 *
 * Shared logic for building server type selection prompts used by
 * both the deploy and scale commands.
 */

// Minimum RAM for a compose server (Postgres + app + Traefik + app-docker-proxy),
// and with the observability add-on, whose stack doubles the measured peak.
// The evidence is in src/lib/sizing.js above ROLE_MIN_RAM_GB.
export const COMPOSE_MIN_RAM_GB = 2;
export const OBSERVABILITY_COMPOSE_MIN_RAM_GB = 4;

// Curated K8s profiles (master + database + worker), amd64 only
// (src/lib/deploy/platform.js).
//
// Two triples per profile, because Hetzner's shared-vCPU catalog splits by
// geography (HetznerProvider.FALLBACK_SERVER_TYPES): `types` is the `cpx*2`
// line sold in the EU; `fallbackTypes` is the `cpx*1` line, unorderable in the
// EU since 2026-01-01 but the only one in ash/hil. buildK8sProfileOptions takes
// the first triple fully available in the region.
//
// Not the `cx*3` line: it reads `available: false` in all three EU locations.
// The live catalog (HetznerProvider.isLocationOrderable) is the arbiter.
export const K8S_PROFILES = [
  {
    name: 'starter',
    label: 'Starter',
    hint: 'Good for MVPs and low-traffic apps',
    types: { master: 'cpx22', db: 'cpx32', worker: 'cpx22' },
    fallbackTypes: { master: 'cpx11', db: 'cpx21', worker: 'cpx11' },
  },
  {
    name: 'production',
    label: 'Production',
    hint: 'Recommended for production workloads',
    types: { master: 'cpx32', db: 'cpx42', worker: 'cpx32' },
    fallbackTypes: { master: 'cpx21', db: 'cpx31', worker: 'cpx21' },
  },
  {
    name: 'enterprise',
    label: 'Enterprise',
    hint: 'High-traffic apps with large databases',
    types: { master: 'cpx42', db: 'cpx62', worker: 'cpx42' },
    fallbackTypes: { master: 'cpx31', db: 'cpx41', worker: 'cpx31' },
  },
];

/** Ordered candidate triples for a profile, most-preferred first. */
function profileVariants(profile) {
  return [profile.types, profile.fallbackTypes].filter(Boolean);
}

/**
 * Drop every non-amd64 server type from a provider catalog slice. Every option
 * builder here runs its input through it, so no prompt offers an architecture
 * choice.
 *
 * Reads the `architecture` each provider stamps on its entries, never SKU
 * names. Accepts 'x86' (Hetzner's wording) and 'amd64'. Keeps entries with no
 * `architecture` (DigitalOcean's catalog is all x86). Filters what can be
 * selected, not what is displayed.
 *
 * @param {Array<{name: string, architecture?: string}>} types
 * @returns {Array<{name: string, architecture?: string}>}
 */
export function filterAmd64Types(types) {
  return types.filter(
    (t) => !t.architecture || t.architecture === 'x86' || t.architecture === 'amd64',
  );
}

/**
 * Format a server type label with aligned columns.
 * Pre-computes column widths from the full list so values line up.
 */
function buildAlignedLabels(types) {
  const nameW = Math.max(...types.map((t) => t.name.length));
  const vcpuW = Math.max(...types.map((t) => String(t.vcpu).length));
  const ramW = Math.max(...types.map((t) => String(t.ram).length));
  const diskW = Math.max(...types.map((t) => String(t.disk).length));

  return new Map(
    types.map((t) => [
      t.name,
      `${t.name.padEnd(nameW)} - ${String(t.vcpu).padStart(vcpuW)} vCPU, ${String(t.ram).padStart(ramW)}GB RAM, ${String(t.disk).padStart(diskW)}GB`,
    ]),
  );
}

/**
 * Build select options for Compose server type prompt.
 * Disables types under `minRamGb` (composeFloor in sizing.js), marks minimum
 * and recommended.
 * amd64 only — see filterAmd64Types.
 */
export function buildComposeTypeOptions(regionTypes, defaultType, minRamGb = COMPOSE_MIN_RAM_GB) {
  const filtered = filterAmd64Types(regionTypes).filter(
    (t) => !t.cpuType || t.cpuType === 'shared',
  );
  const labels = buildAlignedLabels(filtered);

  return filtered.map((t) => {
    const tooSmall = t.ram < minRamGb;
    const isMinimum = !tooSmall && t.ram === minRamGb && t.disk <= 40;
    const isRecommended = t.name === defaultType;

    let hint = '';
    if (tooSmall) {
      hint = `need ${minRamGb}GB+ RAM for the full stack`;
    } else if (isMinimum) {
      hint = 'minimum';
    } else if (isRecommended) {
      hint = 'recommended';
    }

    return {
      value: t.name,
      label: labels.get(t.name),
      hint,
      disabled: tooSmall,
    };
  });
}

/**
 * Build select options for K8s cluster size profiles.
 *
 * The region catalog is filtered to amd64 before the availability check, so a
 * region that carries ARM SKUs can no longer make an ARM profile "available"
 * (the old `hasArm ? profile.arm : profile.x86` switch did exactly that in
 * fsn1/hel1/nbg1).
 */
export function buildK8sProfileOptions(regionTypes) {
  const availableNames = new Set(filterAmd64Types(regionTypes).map((t) => t.name));

  return K8S_PROFILES.map((profile) => {
    // First triple fully stocked in this region wins: the current `cpx*2`
    // generation in the EU, the legacy `cpx*1` line in ash/hil. A profile is
    // only dropped when NEITHER generation is fully available.
    const variant = profileVariants(profile).find((v) =>
      [v.master, v.db, v.worker].every((t) => availableNames.has(t)),
    );
    if (!variant) return null;

    return {
      value: profile.name,
      label: profile.label,
      hint: `${profile.hint} (${variant.master} + ${variant.db} + ${variant.worker})`,
      _variant: variant,
    };
  })
    .filter(Boolean)
    .concat([
      {
        value: 'advanced',
        label: 'Advanced',
        hint: 'Choose each node type individually',
        _variant: null,
      },
    ]);
}

/**
 * Detect which K8s profile matches the given server types.
 * Returns the profile name or 'advanced' if no match.
 *
 * A pre-existing ARM cluster (provisioned before the x86-64 standardization)
 * now classifies as 'advanced' rather than matching a named profile — the
 * honest answer, since no offered profile describes it. It still renders: the
 * caller displays the raw current types alongside this label, so nothing goes
 * blank; the operator simply can't re-pick that shape from the profile list.
 */
export function detectCurrentProfile(masterType, dbType, workerType) {
  for (const profile of K8S_PROFILES) {
    // Either generation counts — a cluster provisioned in ash/hil runs the
    // legacy cpx*1 trio and should still classify as its named profile.
    for (const v of profileVariants(profile)) {
      if (v.master === masterType && v.db === dbType && v.worker === workerType) {
        return profile.name;
      }
    }
  }
  return 'advanced';
}

/**
 * Build a flat list of server type select options.
 * Used for K8s Advanced mode individual node selection and the scale command.
 *
 * `filterSharedCpu: false` (scale's per-role pickers) opts out of the
 * shared-vCPU filter ONLY. The amd64 filter is not optional — this builder fed
 * scale's master/database/worker `select()` prompts with the region catalog
 * verbatim, which is how ARM types appeared in the picker for any region that
 * had them.
 *
 * @param {Array} regionTypes - from Provider.getServerTypesForRegion()
 * @param {object} [options]
 * @param {boolean} [options.filterSharedCpu=true] - filter to shared CPU types only
 * @returns {Array<{value: string, label: string}>}
 */
export function buildSimpleTypeOptions(regionTypes, { filterSharedCpu = true } = {}) {
  const amd64 = filterAmd64Types(regionTypes);
  const filtered = filterSharedCpu
    ? amd64.filter((t) => !t.cpuType || t.cpuType === 'shared')
    : amd64;

  const labels = buildAlignedLabels(filtered);

  return filtered.map((t) => ({
    value: t.name,
    label: labels.get(t.name),
  }));
}
