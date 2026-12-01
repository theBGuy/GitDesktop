---
paths:
  - "site/src/content/blog/**"
  - "design/linkedin/**"
  - "site/public/og/**"
---

# Blog posts: copy rules, scheduling, ship checklist

> The root `CLAUDE.md` keeps only a pointer to this file. The flagged-word list
> lives there, under "Reader-facing prose outside the blog", because that section
> is always loaded and the list also governs README, changelog and guide copy.

## Blog-post copy — anti-AI-tell rules (`site/src/content/blog/`)

Article prose ships under the owner's byline; readers (and the owner) flag AI-sounding
copy on sight. Hard rules for post text, learned the expensive way on PR #132 — they
govern phrasing only; technical claims stay empirically probe-verified as ever. They
apply to **every** post, shipped ones included: when a rule tightens, sweep the
back-catalogue in the same change rather than grandfathering it.

- **No earnestness performance.** Never "honest", "genuinely", "truly" as sincerity
  markers ("Two honest caveats"), and no valuation tics ("worth knowing", "worth the
  whole article", "it's worth").
- **No takeaway scaffolds.** "The thing to take away is…", "here's the part that…",
  "the key insight…" — state the point, don't announce it.
- **Flagged words.** Owner-flagged AI-register vocabulary — recast on sight in
  reader-facing prose, even where the use feels natural; code comments exempt.
  The list lives only in the root `CLAUDE.md` ("Reader-facing prose outside the
  blog"), so additions stay a one-place edit.
- **Antithesis budget.** "X, not Y" / "isn't X — it's Y" is a density guide, not a
  ban: keep every instance where the contrast IS the technical point being made, and
  cut the rest — reflex-reaching for the scaffold is the tell, especially twice in
  adjacent paragraphs.
- **Em-dash budget.** ≈7 per 1k words of running prose — list-item glosses, tables,
  and code don't count toward the rate. No paired "— aside —" interrupters; recast
  with commas or parentheses.
- **Closers written fresh every post.** The "Or don't do any of this" heading is a
  series motif; the prose beats under it are not. Never reuse a prior post's scaffold
  ("I write a Git client, so…", "Same X, same Y, minus Z", "Either way, the thing to
  take away…").
- **Measured numbers trace to transcripts.** Any figure you *measured* must be
  visible in a code block the reader has already seen — drop or demonstrate, never
  assert. Documented facts (version numbers, release dates, config defaults) may be
  cited directly.
- **Wrap band.** Prose lines ~76 chars, 81 max; no orphaned short lines
  mid-paragraph, no one-word paragraph trailers. Bare URL / link-target lines are
  exempt — never break a URL to satisfy the band.
- **Voice constants** (house style for the series): cold second-person open and a
  one-line Git aphorism close for technical posts (new words each time). Spelling
  and personal voice follow the post's **byline author** — derive them from that
  author's own writing, never from patterns shared by previously generated posts
  (two generated texts agreeing is one drafting process sampled twice, not
  evidence of a house style).

Blog mechanics (not copy) — **scheduling**: a future `pubDate` keeps a post
out of production builds — it behaves like a draft (visible in DEV and Pages
previews) until the daily `site-scheduled-publish` cron (00:37 UTC nominal;
GitHub can delay runs, so precision is the day, not the hour) rebuilds the
site. Use a **bare date** — midnight UTC, still the prior evening in US time
zones. A time component doesn't schedule an hour: the post appears on the
first production build after its timestamp — the daily cron, or any earlier
push/release rebuild — so a timestamp past ~00:37 UTC waits for the next
daily run unless an unrelated rebuild lands sooner.

## Shipping a blog post — the post is not the whole deliverable

A post ships with a **cover set**, every time, in the same change. Do it
unprompted, the same way feature work updates its docs:

1. **The post** — `site/src/content/blog/<slug>.md`, copy following the
   anti-AI-tell rules above, frontmatter per the collection schema, `pubDate`
   set per the scheduling mechanics above.
2. **The cover set** — `design/linkedin/<slug>/`. Copy `_template/` there,
   sketch two or three real alternatives (not variations on one idea), judge
   them at feed width in `out/thumbs.png`, set `CHOSEN`, then run
   `node design/linkedin/<slug>/build.mjs`. One run publishes `cover.png`
   (2400x1256, the LinkedIn master), `cover-1200.png`, and `cover-devto.png`
   (1000x420). The shared canvas, the series motifs, and the class names the
   kit reserves are all in `design/linkedin/README.md`.
3. **The OG card** — run `node site/scripts/og-blog.mjs` from the repo root
   (the script is cwd-independent) to derive `site/public/og/<slug>.png` plus
   its `.webp` sibling from the cover, and commit both — public/ is in the repo
   even though its design/ source isn't
   (the required `guards` check re-runs the reference check via
   `scripts/check-og-cards.mjs`, so a missing card fails every PR). The post's
   frontmatter carries the matching `ogImage` + `ogImageAlt` pair (the alt
   describes the card's artwork). When the newest post carries a card it
   becomes the blog index's featured slot; skipping this step leaves the slot
   empty — there is no fallback to an older card.
4. **Verify the site still builds** — `pnpm build:site`.

No changelog fragment: the blog is site-only work, and steps 1–3 are the
record.

`design/` is gitignored, which is why this needs writing down at all: a missing
cover shows up in no diff and no CI check, so nothing but this list will catch
it. Confirm `design/linkedin/<slug>/cover.png` exists on disk before calling a
post shipped. A fresh clone having no covers is expected, not a gap to fill.
