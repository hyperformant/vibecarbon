# 2026-12-08: A generated app's home page is generic, and the Carbon8 page stays in the library

The template's `/` is now a generic landing page built from the six generic
sections (`carbon/src/client/components/sections/`: hero, features, pricing,
FAQ, call to action, footer). Carbon8's own marketing page keeps every one of
its components and moves to `pages/Carbon8Home.tsx` at `/carbon8`, served with
`noindex`. The generic sections' default copy moved out of the components into
the locale file (`home.*`, and `footer.*` for the footer every public page
shares). `/home-preview` is gone.

**Why:** a project made with `carbon8 create` opened on Carbon8's marketing
page: Carbon8's slogan, its provider table and its newsletter form, under the
customer's own name. The generic page had been built at `/home-preview` and
never swapped in. Its copy was hard-coded English, which the template's own
rule forbids, so a project that added a language would have kept an English
home page and footer.

Brandon chose this over a build-time switch or a `create` flag (2026-12-08):
no setting a customer never uses, and one route line for a project that wants
the Carbon8 page as its home. He also chose to leave `/carbon8` reachable in
generated apps, as a worked example of a full page built from the library.

Carbon8's own site (`carbon8-web`) is a generated project. Its copy made
before this change still has the Carbon8 page at `/`. Made again from a later
release, it points `/` at `Carbon8Home` in `App.tsx`.

**Do not undo:** pointing the template's `/` back at the Carbon8 page so the
template "shows the product". Every customer then ships our marketing copy
until they notice. Do not delete the Carbon8 page or its sections either:
they are the library's largest worked example and `carbon8-web` is built on
them.

**Guard:** `tests/unit/template/home-page-is-generic.test.ts`. It lives in
this repo and not in the template, because a customer replaces their home
page and a test shipped with it would fail on that edit.
