# 2026-12-06: The product is Carbon8, renamed from vibecarbon (#754)

Everything this repository names after the product now says carbon8: the npm
package and its command (`carbon8`), every `CARBON8_*` variable,
`.carbon8.json` and `.carbon8/` in a project, `~/.carbon8` on the operator's
machine, the names and `carbon8.dev/` labels of what a deploy creates on a
server or in a cluster, the site (carbon8.dev), the repository
(hyperformant/carbon8) and the contact addresses. Prose says Carbon8.

Carbon8's own logo is the three files Brandon supplied: the lockups are the
README banners (`docs/assets/banner-light.svg`, `banner-dark.svg`) and the
icon is `docs/assets/carbon8-icon.svg`. `scripts/banner-generator.py`, which
stacked the old mark over the old wordmark, is gone.

A created project does not carry Carbon8's mark. The app's `logo-icon.svg`,
`favicon.svg`, PNG icons and `og-image.png` are a plain hexagon in the theme's
gradient, a generic mark to replace. `src/lib/logo-generator.js` composes that
icon with the project's name (caps on the hexagon's straight side, y=265 to
747), and the app's own four lockup and wordmark files are its output for
"Your App". The generator writes its path data itself: opentype.js 2.0.0
writes NaN for a coordinate within a millionth above a whole number, which
the hexagon's whole-number band produced for any name with an A.

The old name stays in the files `tests/unit/docs/old-name-census.test.ts`
lists, for four reasons:

- Releases up to v0.56.0 fetch the version channel from
  `raw.githubusercontent.com/hyperformant/vibecarbon/channel/`. GitHub serves a
  renamed repository's files under both names (checked on a renamed public
  repository: 200, no redirect), so they keep reading it, and
  `scripts/version-channel.mjs` still counts them as readers.
- Copies of released files and a recorded corpus are pinned by their bytes.
- The image sources under `docker/` are pinned by fingerprint, and
  `package.json`'s `repository.url` must equal their source label. They move
  together, with a rebuild of the four images.
- An e2e results db written before the rename names its version column after
  the old product. `tests/e2e/metrics/db.ts` renames the column when it opens
  one. Run 47698244512 lost its perf table update without this: the leg ran
  on an older commit and the publish job read its db with main's code. This
  is our own test data, not a reader for a project's old names.

**Why:** Brandon renamed the product on 2026-12-06 and supplied the logos,
and ruled the same day that a created project gets a generic icon, not
Carbon8's.
There are no known users, so nothing reads the old names: a project made by
an older CLI is not carried over, and `carbon8` does not look for
`.vibecarbon.json`, `VIBECARBON_*` or resources under the old names.

**Do not undo:** do not put Carbon8's mark in the app's assets: every created
project would ship it as its own. Never create a repository named
hyperformant/vibecarbon again. Released CLIs read the version channel under that name, and the
channel chooses the images that run on servers. Do not rename the pinned
copies or the recorded corpus: their value is their bytes. Do not add a
reader for the old file, variable or resource names.

**Guard:** `tests/unit/docs/old-name-census.test.ts` (the old name is in no
tracked file or path but the listed ones),
`tests/unit/lib/version-channel-lines.test.ts` (a release that fetches under
the old repository name is still served),
`tests/unit/lib/logo-generator.test.ts` (the caps sit on the icon's band,
every coordinate is a number, the app's own logo files are the generator's
output).
