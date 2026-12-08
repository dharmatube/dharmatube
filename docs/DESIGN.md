# DharmaTube UI design (2026-11-04)

> **2026-11-23: the layout, components, type scale, glass, spacing and motion now follow the shared engine's current
> front end**: neutral white / near-black pages instead of
> warm paper, clear glass (bars blur 6 px over a lifted backdrop, the tab capsule 3 px with a lens band, halos behind
> glyphs), the search-or-ask box with its travelling lights and example questions, a language menu of links, continuous
> corners and press feedback, sans titles at the engine's sizes. DharmaTube keeps: saffron for where you are (active rail
> item, chip, tab, transcript line) and the logo (option D); the system font stack without a named Han font and the line
> heights by script (section 3); Literata only for the names in many scripts on hero pages and the home's subject
> columns (section 4); the hero pages, the subtitle strip and the watch page's modules. Sections 2, 3 and 9 below describe
> the design before the port where they disagree with this note.

The product in one line: break down the barriers to information, pick out the essential teachings, add translated subtitles, break down the language barrier. The shell comes from FashionTube, which copies HackerTube and YouTube: rail, chips, grid, glass floating layers, iOS tab bar. This file describes what was actually built on top of it. `site/public/app.css` holds the values.

## 1. What is different from FashionTube

FashionTube's page is carried by images. Here most thumbnails show someone at a podium, so type carries the page, and the translated title is the most important thing on a card. The page that makes the product is the text, topic, practice or teacher page, not the feed.

## 2. Look

| token | light | dark | used for |
|---|---|---|---|
| `--bg` | `#FAF6EE` warm paper | `#15120D` warm near-black | page |
| `--bg-2` | `#F2ECDF` | `#231F18` | description box, series nav, restricted note |
| `--text` / `-2` / `-3` | `#1F1A13` `#4A4236` `#685F50` | `#F3ECDF` `#D8CFBE` `#ACA290` | ink |
| `--saffron` | `#D9730B` | `#F0A044` | logo, current-line marker |
| `--saffron-ink` | `#8F4A00` | `#F4B26A` | saffron as text |
| `--saffron-soft` | saffron at .14 | saffron at .17 | behind active items |

**Saffron means one thing: where you are.** Active chip, active rail item, active tab, the current transcript line, and the logo. Everything else is ink on paper. Primary buttons are ink. The AI tag is neutral grey so it reads as a fact, not a highlight.

No lotus, gold, Buddha images or anything that favours one tradition. Icons are plain strokes: an open book for texts, a person for teachers, a speech balloon for subjects, a dividing stem for traditions.

## 3. Type

- **Sans:** the system stack (`-apple-system` first). No Han font is named, on purpose: with `lang` set on every title and name, the browser picks the right regional forms for Japanese, Korean, Simplified and Traditional. Naming PingFang SC first would draw Japanese 経 in a Chinese shape. A tail of named fonts covers Thai, Burmese, Sinhala, Khmer, Lao, Tibetan, Devanagari and Bengali on systems without a default.
- **Serif: Literata** (OFL), self-hosted in `public/fonts`, Latin, Latin Extended and Vietnamese subsets with `unicode-range`, 52 + 43 + 11 KB. It was drawn for reading long texts on screens, and it has the IAST diacritics (ṛ ñ ā ṭ ś) that Sanskrit and Pali names need. Han falls to Songti / Hiragino Mincho / AppleMyungjo by `lang`.
- **Where each goes:** large type (hero names, page and section titles, watch title, lead titles, index rows) uses `--font-serif`. Card and row titles use `--font-title`: Literata in Latin-script languages, the system sans in Chinese, Japanese and Korean, because small Han serif reads thin. Thai, Lao, Khmer, Burmese, Sinhala and Devanagari have no serif on most systems, so the sans takes the serif's place there as well, which also keeps their digits and brackets in one face.
- **Tibetan has its own rule.** Han fonts built for GB 18030 contain Tibetan letters without the shaping, so a Han font earlier in a stack draws dotted circles. Anything tagged `bo` goes straight to Kailasa or Noto Serif Tibetan.
- **Line height by script,** through `--lh-title` and `--lh-body` set with `:lang()`. Latin and Han 1.32 / 1.5, Vietnamese 1.4 / 1.58, Thai and Lao 1.58 / 1.72, Burmese, Khmer, Sinhala and Devanagari 1.7 / 1.8, Tibetan 1.95 / 2.05. No title has a pixel line height, so stacked marks are never clipped. Romanised Sanskrit and Pali (`sa-Latn`, `pi-Latn`) stay at the Latin values.
- No all-caps, no tracked kickers, no monospace labels, no middle-dot meta strings. Meta items are separated by space.

**Plurals:** a string can have a `<key>.one` form in its own language file. English and Spanish do; a language without plurals never picks up the English singular. Facts that say nothing (1 tradition, 1 language) are left off the hero line.

**Every title and name carries `lang`.** A title shown in the viewer's language gets the UI code; an original gets the video's `orig_lang`; a name gets the key it came from (`sa-Latn`, `pi-Latn`, `bo`, `ja` …). Glosses say whether they are `zh` or `en`.

## 4. Names: the viewer's, and the original

A text page opens with its name in the viewer's language at up to 80 px, then one line in the serif with its name in the original language: Prajñāpāramitāhṛdaya for the Heart Sutra, Dhammapada's Pali, a Tibetan treatise's Tibetan, a teacher's name in their own script (`originalName` in `views/components.tsx`: by the text's tradition, the teacher's school). Hovering it shows its language. One plain line of gloss follows. Until 2026-12-04 the line held every name the entity goes by (Prajñāpāramitāhṛdaya, Heart Sutra, 般若心経, 반야심경, Bát Nhã Tâm Kinh …); the stacked scripts broke the tone, so the hero, /texts and the index rows show the original only. The search page's entity card still lists the other names (a reader who searched one of them sees it there).

The home page has none of this (2026-12-04: the lines in other scripts at the top of the home page broke its tone). It opens the way FashionTube's does: the chips, one line about the site, then video shelves with pictures at once (Live first when anything is live or upcoming, then the essentials). Texts, teachers and subjects are picture shelves further down (`src/lib/home-names.ts`): a cover from one of the name's talks, the name in the viewer's language on one line, its count; "More" opens /texts, /teachers, /topics. The count per tradition ("the same subject, as each tradition teaches it") is on /texts and on each text's own page.

## 5. Hero pages (`/text` `/topic` `/practice` `/teacher`)

```
Texts
心经                                   hero name, serif, up to 80 px
Prajñāpāramitāhṛdaya                   the name in the original language, serif, 18–24 px
One plain line of gloss.               serif, 18–21 px
46 videos   4 traditions   12 languages
───────────────────────────────────────  a full-weight ink rule: the study starts here
How each tradition teaches it
Theravada 12  Mahayana 18  Vajrayana 9   anchors
Spoken in  [All] [Chinese 12] [English 9] [Burmese 4] …   links, each state has a URL
─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─
Theravada     [lead thumb]  Lead title, serif
12 videos                   original, small
See all                     channel, spoken in, kind; summary if in your language
(sticky)      ── row: small thumb, title, original, meta
              ── row
```

Each tradition is one block with its name in a sticky margin, so the page reads as one composed list and not a pile of cards. The first talk is larger; the rest are rows. On phones the margin becomes a heading line, the lead thumbnail goes edge to edge, and rows are capped at five with "See all".

`?spoken=my` filters by spoken language and keeps the grouping. `?tradition=mahayana` lists every talk of one tradition, paged. Both work without JavaScript. A teacher page has the same shape, with school, years and tradition in the top line, and "Texts they teach" and "Subjects they teach" under the list.

Text glosses live in `site/src/i18n/text-gloss.json` because `glossary/texts.jsonl` has no gloss field yet. Term glosses come from entity data. Both exist only in Chinese and English, so other languages read the English line, tagged `lang="en"`.

## 6. Video cards

Translated title first, in the UI language, 2 lines. A zh-Hant reader with no stored Traditional title gets the Chinese label converted to Traditional characters at render time (OpenCC table, `lib/zh-hant.ts`), never Simplified. The original title small underneath when it differs, tagged with its language, 1 line, after a small grey "AI 译" tag: the title above is not YouTube's (API Services policies III.E.4.h ask for a visible mark; a tooltip is not seen on a phone). Then channel, then spoken-language label (原声 缅甸语) and kind of talk. Duration on the thumbnail. No view counts anywhere. No upload age on ordinary cards: a teaching from 2012 is not worse for its age, and the watch page has the date. Streams keep their time. `restricted` videos carry a small plain flag on the entity, series and channel pages; feeds and related lists never show them.

Cards carry `data-tr-title="<video_id>"` on the title link. When `titles.js` swaps in a lazy translation, `app.js` notices, reveals the original line and sets the title's `lang`.

## 7. Watch page

Wide (≥ 1180): player and subtitle strip on the left, transcript beside them at the same height where YouTube puts it, so the title stays in the first screen. Related videos under the transcript, or at the top of the column when there is no transcript. Narrow: stage, transcript, then everything else. On phones the player and the strip are pinned as two sticky siblings; the page scrolls under the strip.

The player gets `cc_lang_pref` and `hl` from the UI language (`zh` → `zh-Hans` / `zh-CN`, `zh-Hant` → `zh-TW` for `hl`). YouTube's own captions draw over the video, so they are never forced on (no `cc_load_policy`, no track chosen; decided 2026-11-28): they show only when the viewer turns them on in the player, in their language when the video has it, and `watch.js` turns them off whenever our band has lines.

**Subtitle strip states (`#sub-strip[data-state]`):**
- `none`: one quiet line in the page, not glass and never pinned (2026-11-27, finding F15): "No transcript yet." and a disclosure, "Captions in your language", that opens the hint (CC in the player shows YouTube's captions when the video has them; on YouTube, Settings, Subtitles, Auto-translate) and the link to YouTube. Auto-translate does not render inside the embed, so it is not offered there. On phones only the player stays pinned. The band is pinned only when there are lines to show. The phone player is never under 200 px tall (YouTube's minimum player viewport).
- `idle` / `ready`: press-play hint and the language menu (the 8 UI languages plus "Original only").
- `live`: the current original line, its translation, and the "AI translation" tag (`video.ai_tr`) when the source is not a human or official track (`original`, `subtitles`, `human`, `official`, `track`). The transcript shows the same note once.

`watch.js` compares languages with `langKey()`: `zh-Hant`, `zh-TW`, `zh-HK` and `zh-MO` are one reader and other `zh` tags another; everywhere else the primary subtag decides.

**Under the title:** the original title with its AI tag when the headline is a translation; channel line; restricted note; series nav (position, previous, next); about box (date, spoken language, kind, tradition, teacher and text chips, AI summary, description); AI panel; terms in this video with their gloss; how other traditions teach the video's text or main subject.

## 8. Shell (kept from FashionTube)

Breakpoints: phone `< 768`, tablet `768–1279` (mini rail), desktop `≥ 1280` (full rail, toggle to mini; the watch page always uses mini).

Rail: Home, Texts, Teachers, Subjects, Languages, Live; For You, Later, History; Traditions (4); Browse; About. Mini rail shows the first two groups and About.

Phone: glass top bar with logo and language picker on one row and the search-or-ask field on the next. The language picker stays on the phone's top bar because language is half of what the site is for. Large title collapses into the bar. Floating glass tab capsule: Home, Texts, Later, Search, More. More is the `/browse` page with grouped rows, then the schools (grouped under the five traditions) and the content types as two chip rows. 44 px targets, `-apple-system`, no hover-only affordance, native overscroll.

Chips row: All, Live, the 4 traditions. Tradition pages show their schools as chips (plus 综合 / General for channels with no single school). Channel cards carry a school pill and, when it is not plain teaching, a content pill. Nothing on a card or a page grades a channel: no badge, tier or mark (the pipeline's working value per channel still nudges the order of lists: `docs/STANDARD.md`, "How talks are placed").

## 9. Glass rules (unchanged, warmer tint)

Glass that reads dark, grey, heavy or muddy has been turned down every time it was tried. These rules stand:

1. Glass only on floating layers: header, phone tab bar, subtitle strip, sheets. Rail, cards, chips, description box and transcript are solid.
2. At most 3 glass blocks on screen, never nested.
3. Light, thin, translucent: warm white fill `255 252 245` at .56–.64 (sheets .80), blur 20 px, saturate 180 %. Edges are a 1 px top highlight, a faint bottom line, a 0.5 px hairline, a soft near shadow.
4. Edge-to-edge bars have no side rim and no float shadow. Floating pieces get the rim and shadow.
5. One material, one set of variables, tuned separately for dark (warm graphite `40 35 28` at .52–.60).
6. Pure CSS, `-webkit-backdrop-filter` first, no SVG refraction. Every gradient is one colour at two alphas (no `to transparent`, which shows a dark band in WebKit).
7. `prefers-reduced-transparency` and browsers without backdrop-filter get the same colours at .96. `prefers-contrast: more` swaps the hairline for a 1 px line.
8. Text on glass uses `--glass-text-2` and one weight up.

## 10. Motion

Press scale .96 on touch in 120 ms, sheets slide up 320 ms `cubic-bezier(.32,.72,0,1)`, bar title crossfade 200 ms, cross-document view transition 180 ms. Nothing moves unless a person did something. All of it is off under `prefers-reduced-motion: reduce`.

## 11. Logo

The installed logo: saffron rounded block, white triangle, bold "Dharma", light "Tube" (Inter outlines), the same pattern as FashionTube's first logo. `scripts/brand-gen.py` writes logo variants as outlined SVG and `scripts/brand-png.mjs` makes the app icons. The web manifest's `background_color` and `theme_color` are the app icon's tile, saffron `#D9730B` (2026-12-04, as FashionTube's are its tile; they were the cream `#FAF6EE`), so the installed app's splash is the icon's own ground; the pages' `theme-color` (white light, `#0f0f0f` dark) takes over once a page loads. A new icon with another tile changes both.
