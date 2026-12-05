# Outside sources for the curator

The curator answers from DharmaTube's own videos. An outside source is a tool it may call for what the library cannot hold: dates of retreats and ceremonies, a monastery's address, whether a teacher is still teaching, news. Code: `site/src/ai/sources/`. Today there is one source, the live web. This page says how it works and how to add another one (a sutra corpus such as SuttaCentral or CBETA, a glossary, a monastery directory).

## Rules every source follows

- **Library first.** The source is offered as a tool, never called before the library search. Teaching and doctrine come from the videos.
- **Factual questions only, decided in code** (`sources/gate.ts`): places, events, dates, a teacher's life or status, news, books. Never for doctrine or "how do I practise", restricted practices, crisis, distress, low mood, medication or politics. The router opens no source unless the latest question passes; the agent checks again with the safety flags. A crisis message is answered before any of this and never reaches a model or a source.
- **Cited and marked.** Every fact from a source carries a mark `[w:A]` right after it. The page shows the mark as a chip ("web A") that opens the page, and lists the pages under "From the web" with the note that they are not in the library (8 languages, `public/ai.js`). Marks for letters no source gave are removed; a headline that states the web's answer without its mark gets the marks of the sentence it sums up.
- **Excluded teachers and groups stay out** (`sources/excluded.ts`, kept in step with `channels/excluded-teachers.jsonl`; a test checks every name there is listed). Their names go to the source and the curator as "do not recommend"; their own sites and content farms are never cards; cards and sentences naming them are dropped unless the viewer asked about them by name.
- **No help lines or phone numbers from the web.** Sentences with either are removed before the curator reads them (help lines are the site's to give, `safety.ts`). An answer that turns to help lines anyway loses all its web sentences and cards.
- **Capped, switchable, offline in dev.** Each source has a daily cap in code, a kill switch, and a mock that is used whenever the chat provider is the mock or the request is local without the key. Tests and `wrangler dev` spend nothing unless the chat provider is real and the key is set. Tokens a source spends count against `AI_DAILY_TOKEN_BUDGET`; per-person limits are unchanged.
- **At most one call per source per question**, and only by the tool name the source declares.

## The web (`sources/web.ts`)

DeepSeek's official API with its server-side search (ported from FashionTube `site/src/ai/web.ts`): model `WEB_MODEL` (`deepseek-flash`), thinking off, `deepseek_web_search` (or `deepseek_read_url` alone for a link the viewer pasted), 800 tokens, 20 s timeout. One more try when the answer came from memory (no search ran); after that it reports that it could not check.

| setting | default | meaning |
|---|---|---|
| `DEEPSEEK_API_KEY` (secret) | unset | without it the web is off in production. Not `AI_API_KEY` (that moves every AI task to the openai-compat provider) |
| `WEB_ENABLED` | `1` | `0` = off everywhere, key or not |
| `WEB_DAILY_CALLS` | `200` | billed searches + page reads per ET day (KV `web:<day>:calls`); at the cap the tool is not offered until midnight ET; `0` = off |
| `WEB_MODEL` | `deepseek-flash` | |

Measured 2026-11-29 on local dev with the real key (8 questions, 7 web calls): 1–4 searches per answer (16 in all), 3.6–13k input and 70–220 output tokens per web call, 2.1–4.1 s for the web call, 8–14 s for the whole answer. A web answer costs about **$0.0045** (tokens at $0.30 / $1.20 per M, searches $0.75 per 1,000), about $0.002 per billed call, so the cap of 200 calls is at most about **$0.40 a day**. The web call's ~9k tokens plus the curator's second model call also come out of `AI_DAILY_TOKEN_BUDGET` (1M): about 16k tokens per web answer, so the budget, not the cap, may be what stops a busy day.

## Adding a source

1. Write `site/src/ai/sources/<name>.ts` exporting a `Source` (`sources/types.ts`):
   - `id` (the `source` on its cards), `tool` (the tool name the curator calls), `brief` (its line in the prompt's tool list: `name {args}  what it returns`) and `when` (one line: when to use it, and when not).
   - `mode(env, {mock, local})`: `'live' | 'mock' | 'off'`. Off when its switch is off or its key is missing in production; mock when `mock` is set or the request is local without the key.
   - `open(env, now)`: false once today's cap is used up (keep the count in KV like `web.ts` does, per ET day, with a var for the cap and `0` = off).
   - `normalize(args)` for the model's loose arguments, and `ask(env, args, ctx)` returning a `SourceAnswer`: plain `text`, `marked` text with `[w:A]` after each fact, `cites` lettered A, B, … (`{url, title, site, date?, letter, pref?, source}`), billed `calls`, `inTokens`, `outTokens`. Never throw: `{ok: false, reason}`.
   - Run what comes back through `mentionsExcluded` / `blockedHost` (`excluded.ts`) as `web.ts` does.
2. Add it to `SOURCES` in `sources/index.ts`. It becomes a tool (`tools.ts`), its `brief` and `when` go into the prompt only when it is open, the gate and the safety rules apply to it, and its letters follow the web's (web A–C, the next source D…), so every mark stays unique.
3. A source that is only a list of trusted sites (no API of its own) does not need a tool: give a `Source` whose `mode` is always `'off'` and whose `prefer` lists `{host: name}`, or add the hosts to `PREFERRED` in `sources/publishers.ts`. The web search names them to DeepSeek and puts their pages first.
4. Add its variables to `site/src/ai/types.ts` and `site/wrangler.jsonc`, a mock, and tests in `sources/*.test.mjs` (they run in `npm test`): offered / not offered, cap, mock with no network, the excluded filter.
5. Say in the privacy page (`privacy.ai.p`, 8 languages) what it sends and where.

No new source is connected yet. Candidates: SuttaCentral (Pali canon, an open API), CBETA (Chinese canon), 84000 (Tibetan canon in English), the glossary already in `site/src/ai/glossary.ts`, a monastery directory.
