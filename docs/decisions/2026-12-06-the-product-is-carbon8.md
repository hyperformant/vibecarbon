# 2026-12-06: The product is Carbon8, renamed from vibecarbon (#754)

Everything this repository names after the product now says carbon8: the npm
package and its command (`carbon8`), every `CARBON8_*` variable,
`.carbon8.json` and `.carbon8/` in a project, `~/.carbon8` on the operator's
machine, the names and `carbon8.dev/` labels of what a deploy creates on a
server or in a cluster, the site (carbon8.dev), the repository
(hyperformant/carbon8) and the contact addresses. Prose says Carbon8.

The app ships the three logo files Brandon supplied as `logo-icon.svg`,
`logo-light.svg` and `logo-dark.svg`. The wordmark files are the lockup's
lettering alone, and `favicon.svg`, the PNG icons and `og-image.png` are the
icon on a square or black canvas. `src/lib/logo-generator.js` is measured
against the new icon (a canvas 1660 tall, caps from 235.04 to 1401.43), so a
created project gets the icon, then its own name. The README banners are the
lockup files themselves, and `scripts/banner-generator.py`, which stacked the
old mark over the old wordmark, is gone.

The old name stays in the files `tests/unit/docs/old-name-census.test.ts`
lists, for three reasons:

- Releases up to v0.56.0 fetch the version channel from
  `raw.githubusercontent.com/hyperformant/vibecarbon/channel/`. GitHub serves a
  renamed repository's files under both names (checked on a renamed public
  repository: 200, no redirect), so they keep reading it, and
  `scripts/version-channel.mjs` still counts them as readers.
- Copies of released files and a recorded corpus are pinned by their bytes.
- The image sources under `docker/` are pinned by fingerprint, and
  `package.json`'s `repository.url` must equal their source label. They move
  together, with a rebuild of the four images.

**Why:** Brandon renamed the product on 2026-12-06 and supplied the logos.
There are no known users, so nothing reads the old names: a project made by
an older CLI is not carried over, and `carbon8` does not look for
`.vibecarbon.json`, `VIBECARBON_*` or resources under the old names.

**Do not undo:** never create a repository named hyperformant/vibecarbon
again. Released CLIs read the version channel under that name, and the
channel chooses the images that run on servers. Do not rename the pinned
copies or the recorded corpus: their value is their bytes. Do not add a
reader for the old file, variable or resource names.

**Guard:** `tests/unit/docs/old-name-census.test.ts` (the old name is in no
tracked file or path but the listed ones),
`tests/unit/lib/version-channel-lines.test.ts` (a release that fetches under
the old repository name is still served),
`tests/unit/docs/terminology-census.test.ts` (the README banners are the
app's lockups, byte for byte), `tests/unit/lib/logo-generator.test.ts` (the
caps sit on the icon's band).
