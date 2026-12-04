/**
 * The one apt lock-contention fix, shared by every apt-get invocation we emit.
 *
 * Ubuntu runs `unattended-upgrades` on first boot and it holds dpkg's
 * lock-frontend for up to minutes; apt by default tries once and exits 100.
 * `-o DPkg::Lock::Timeout=N` makes apt block on the frontend and inner dpkg
 * locks instead. It does not cover apt's own list lock, so post-boot refreshes
 * call aptWaitForDailyUnits() first (tests/unit/deploy/apt-daily-wait-census.test.ts).
 * Never replace it with a `fuser` poll: that checks the wrong locks and races.
 * tests/unit/deploy/apt-lock-timeout-census.test.ts pins every apt-get site,
 * since the shell templates under carbon/ cannot import the constant.
 * Why: docs/decisions/2026-08-20-every-apt-get-waits-for-the-dpkg-lock.md
 */

/**
 * Seconds apt will wait for a dpkg lock before giving up.
 *
 * 300s covers a first-boot unattended-upgrades run with margin (observed
 * 30-120s on the images we deploy). It is deliberately finite rather than
 * negative/infinite: a genuinely wedged dpkg should surface as a failed
 * deploy step with apt's own error, not as a step that hangs until the
 * caller's timeout fires with no explanation.
 */
export const APT_LOCK_TIMEOUT_SECONDS = 300;

/**
 * The literal option string to splice into an apt-get command line. Goes
 * before the subcommand: `apt-get -o DPkg::Lock::Timeout=300 install -y ...`.
 */
export const APT_LOCK_OPT = `-o DPkg::Lock::Timeout=${APT_LOCK_TIMEOUT_SECONDS}`;

/**
 * Stops apt asking DNS for `_https._tcp` SRV records before it connects.
 * DigitalOcean's resolver takes 31 s to answer that query (the other four
 * providers answer in under 0.1 s), which made a narrow `apt-get update` take
 * 10 s and a package download 15 s there. Nothing we install uses SRV records.
 */
export const APT_NO_SRV_OPT = '-o Acquire::EnableSrvRecords=false';

/**
 * Build a lock-safe apt-get command line.
 *
 * @param {string} args - everything after `apt-get`, e.g. `install -y -qq curl`
 * @returns {string} the full command, with the lock timeout applied
 */
export function aptGet(args) {
  return `apt-get ${APT_LOCK_OPT} ${APT_NO_SRV_OPT} ${args}`;
}

/**
 * Where the boot refresh writes its hook-silencing apt config. /run is tmpfs:
 * a refresh killed mid-way leaves nothing in apt's config, and a reboot clears
 * the file. `apt-get -c` loads it after apt.conf.d, so its `#clear` lines win
 * over Ubuntu's own `99update-notifier` and friends.
 */
export const APT_QUIET_CONF = '/run/vibecarbon-boot.conf';

/**
 * Index targets a server never reads: translations, command-not-found data and
 * the desktop AppStream metadata. Measured on five providers, fetching these
 * dominates a full `apt-get update`.
 */
export const APT_TRIMMED_INDEXES = [
  '-o Acquire::Languages=none',
  '-o Acquire::IndexTargets::deb::CNF::DefaultEnabled=false',
  '-o Acquire::IndexTargets::deb::DEP-11::DefaultEnabled=false',
  '-o Acquire::IndexTargets::deb::DEP-11-icons-small::DefaultEnabled=false',
  '-o Acquire::IndexTargets::deb::DEP-11-icons-hidpi::DefaultEnabled=false',
].join(' ');

const APT_HOOKS_CLEARED = [
  'APT::Update::Post-Invoke-Success',
  'APT::Update::Post-Invoke',
  'APT::Update::Post-Invoke-Stats',
  'APT::Update::Pre-Invoke',
];

/**
 * An `apt-get update` with Ubuntu's post-update hooks silenced for this one
 * refresh (they cost more than the refresh on a fresh image). One line of POSIX
 * sh, double quotes only so it embeds in a single-quoted YAML scalar. The
 * config goes to `confPath` and is loaded with `apt-get -c`, never written into
 * apt.conf.d; the command's exit status is apt's own, also under `set -e`.
 *
 * @param {string} [opts] - extra apt options placed after `update -qq`
 * @param {string} [confPath] - where the config is written
 * @returns {string}
 */
export function aptQuietUpdate(opts = '', confPath = APT_QUIET_CONF) {
  const clears = APT_HOOKS_CLEARED.map((k) => `"#clear ${k};"`).join(' ');
  return `printf "%s\\n" ${clears} > ${confPath}; apt-get -c ${confPath} ${APT_LOCK_OPT} ${APT_NO_SRV_OPT} update -qq${opts ? ` ${opts}` : ''}`;
}

/** aptWaitForDailyUnits' own bound, for an ssh timeout that has to outlast it. */
export const APT_DAILY_UNITS_WAIT_SECONDS = 300;

/**
 * Block until apt-daily.service and apt-daily-upgrade.service are not running,
 * for an apt refresh that runs after boot over ssh. `apt-get update` takes
 * lists/lock without waiting (DPkg::Lock::Timeout does not apply to it), so a
 * refresh that overlaps apt-daily exits 100. One blocking call, not a loop:
 * `systemd-run --wait` starts a no-op unit ordered After= both services, and
 * systemd runs it once they are done. Bounded by `timeout 300`, skipped where
 * systemd-run is missing, and it fails open: if the wait itself fails the
 * refresh runs as it would have without it.
 *
 * @returns {string} one line of POSIX sh, safe under `set -e`
 */
export function aptWaitForDailyUnits() {
  return `{ command -v systemd-run >/dev/null 2>&1 && timeout ${APT_DAILY_UNITS_WAIT_SECONDS} systemd-run --quiet --wait --property=After=apt-daily.service --property=After=apt-daily-upgrade.service true || true; }`;
}

/**
 * unattended-upgrade as `vibecarbon update` runs it, for its plan (--dry-run)
 * and its install: every package in one apt transaction. Its default, minimal
 * steps, commits each small set of packages on its own and reloads apt's whole
 * cache after each one, so the daily job can stop cleanly when the server
 * shuts down. With a backlog that costs a dpkg run, its triggers and a cache
 * reload per set: on 2026-11-19 a fresh Hetzner cx23 took 9 to 20 minutes to
 * install 121 security updates that way. Measured side by side in a 2-CPU
 * Ubuntu 26.04 container with 79 updates already downloaded: 453 s and 51
 * trigger runs in minimal steps, 58 s and 6 in one transaction, both leaving
 * nothing pending. `update` runs while someone waits and restarts the server
 * itself afterwards, so it does not need to stop halfway. The daily job keeps
 * Ubuntu's default.
 */
export const UNATTENDED_UPGRADE = 'unattended-upgrade --no-minimal-upgrade-steps';

/**
 * Install packages, refreshing the lists only if the install fails (a package
 * missing from the lists the image shipped with). The fallback update is plain,
 * hooks left in place: it is rare, and silencing is for the trimmed refresh.
 *
 * @param {string} pkgs - space-separated package specs
 * @returns {string}
 */
export function aptInstallOrRefresh(pkgs) {
  const install = aptGet(`install -y ${pkgs}`);
  return `${install} || { ${aptGet('update')} && ${install}; }`;
}
