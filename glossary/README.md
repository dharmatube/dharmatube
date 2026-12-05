# DharmaTube glossary

The word lists behind DharmaTube. The AI translator pulls matching terms from here so subtitles use the right word. The labeller uses the slugs and aliases to recognise one teacher, text or topic across languages, so that 一行禅师, Thích Nhất Hạnh and ティク・ナット・ハン end up on one page.

A blank field is fine. A wrong one gets repeated in every translation, so we leave a field empty unless we can stand behind it.

## Files

Each file has one JSON object per line. Every key is always present, with `""` or `[]` when empty.

| File | One line is | Fields |
|---|---|---|
| `terms.jsonl` | a doctrine, practice, title, person or place | `slug skt pali bo wylie zh zh_Hant en ja ko vi th es gloss_zh gloss_en note aliases` |
| `texts.jsonl` | a sutra, shastra or root text | `slug skt pali bo zh zh_Hant en ja ko vi th es tradition aliases` |
| `teachers.jsonl` | a teacher, living or historical | `slug names{zh zh_Hant en ja ko vi th my si bo} aliases tradition school years` |

- `slug` is kebab-case and never changes once pages link to it. It is used in `/topic/<slug>`, `/practice/<slug>`, `/text/<slug>` and `/teacher/<slug>`.
- `skt` and `pali` use IAST. `bo` is Tibetan script with no final tsheg or shad, and `wylie` is Extended Wylie.
- `tradition` is one of `theravada`, `mahayana`, `vajrayana`, `secular`, `pan` (shared across traditions).
- `years` looks like `1918-1992`, `1945-` (living), `c.480-c.540`, `?-866` or `5th c.`.
- `note` records where traditions translate a word differently, and false friends. It is in Chinese with the original words quoted.
- `aliases` holds other spellings and translations seen in subtitles, including speech-recognition errors we are confident about, such as `comma` for karma. An alias must point at this entry and nothing else, so bare titles like `Rinpoche` or `Thầy` are never aliases.

## Using the terms

Treat a match as a hint for the translator, not as a replacement to apply blindly.

- Match whole tokens and take the longest match. Plain substring matching merges different things: `DN 1` sits inside `DN 16`, `念处经` inside `大念处经`, and `心所` inside `随心所欲`.
- Compare references case-sensitively, because `Sn 1.8` (Sutta Nipata) and `SN 1.8` (Samyutta Nikaya) are different suttas.
- Some language fields are single characters (`空`, `業`), and a few aliases are ordinary words that speech recognition produces (`comma`, `Samantha`).
- Titles often map in one direction only. `老師` in Japanese is the Zen title roshi, but `老师` in a Chinese subtitle just means teacher, and several title rows share `老师`, `法师` or `和尚` as their Chinese rendering. Match title rows from the source language, not back from Chinese. The `note` field flags these.
- Some rows share a name on purpose, such as `tiantai` and `tendai` (both 天台宗). `validate.py` prints these as warnings.

## Corrections

Corrections from translators and practitioners are the most useful contribution this folder can get.

1. Edit the line in the file. Keep it on one line.
2. Run `python3 glossary/validate.py`. It needs Python 3 and nothing else. It checks JSON, slugs, required fields, scripts and alias collisions, and prints coverage per language.
3. Open a pull request saying where the word comes from: a monastery or teacher's own site, 84000, SuttaCentral, CBETA, Lotsawa House, or your own translation practice.

When traditions use different words, keep the most common in the field and add the others to `aliases` and `note`. Do not replace one tradition's word with another's. This folder records usage and takes no side on which reading is right, and `teachers.jsonl` is a name table with no commentary on anyone.
