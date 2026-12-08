// GET /api/v1/openapi.json: the HTTP mirror of the MCP tools, for agents that speak plain HTTP. Built from the tool
// definitions (defs.ts) so the two never drift.
import { MAX_RESULTS, NAME_TYPES, TOOLS, TRADITION_SLUGS, TYPES } from './defs'
import type { Limits } from './limits'
import { LEVEL_WORDS, SUMMARY_LIST, SUMMARY_MAX } from './shape'

const desc = (name: string) => TOOLS.find((t) => t.name === name)?.description ?? ''
type P = { name: string; in: 'query' | 'path'; required?: boolean; description: string; schema: Record<string, unknown> }
const str = (name: string, description: string, o: { required?: boolean; enum?: string[]; inPath?: boolean } = {}): P => ({
  name,
  in: o.inPath ? 'path' : 'query',
  ...(o.required || o.inPath ? { required: true } : {}),
  description,
  schema: { type: 'string', ...(o.enum ? { enum: o.enum } : {}) },
})
const int = (name: string, description: string, min: number, max: number, def: number): P => ({ name, in: 'query', description, schema: { type: 'integer', minimum: min, maximum: max, default: def } })
const limit = (def: number, max = MAX_RESULTS) => int('limit', `How many (1–${max}).`, 1, max, def)
const tradition = str('tradition', 'theravada, mahayana, vajrayana, secular or pan (across traditions).', { enum: TRADITION_SLUGS })

const ok = (schema: string, extra: Record<string, unknown> = {}) => ({
  '200': { description: 'OK', content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } } },
  '400': { $ref: '#/components/responses/BadRequest' },
  '429': { $ref: '#/components/responses/Limit' },
  '503': { $ref: '#/components/responses/Busy' },
  ...extra,
})
const notFound = { '404': { description: 'Not in the library (the body says so and may list the closest matches).', content: { 'application/json': { schema: { type: 'object' } } } } }
const op = (id: string, tool: string, parameters: P[], responses: Record<string, unknown>) => ({ get: { operationId: id, summary: tool.replace(/_/g, ' '), description: desc(tool), parameters, responses } })

/** site: the public origin (lib/origin.ts siteOrigin, else shape.ts DEFAULT_SITE). */
export function openapi(site: string, limits: Pick<Limits, 'ipDay' | 'ipMinute' | 'globalDay'>) {
  const video = { $ref: '#/components/schemas/Video' }
  const nameRef = { $ref: '#/components/schemas/NameRef' }
  const help = {
    safety: { type: 'string', enum: ['crisis', 'distress'], description: 'crisis: only help text comes back (give it to the person as it is); distress: help lines lead the notices and talks about death are left out' },
    help: { type: 'string', description: 'Help text for a person in crisis: give it as it is' },
    notices: { type: 'array', items: { type: 'string' }, description: 'Fixed notes to put ahead of the answer (help lines, medication, quotes, restricted practice)' },
    excluded: { type: 'boolean', description: 'The words name a teacher or group the library leaves out on purpose: no talks' },
    note: { type: 'string' },
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'DharmaTube API',
      version: '1.0.0',
      description: `Read-only access to DharmaTube, an index of Buddhist teaching videos on YouTube from every tradition and language: about 1.6 million talks from about 3,600 channels chosen by a written standard, labeled with tradition, school, teachers, texts, topics, practices, spoken language and level. Free, no key. The same tools are served over MCP at ${site}/mcp. Limits: ${limits.ipMinute} calls per minute and ${limits.ipDay} per day per IP, ${limits.globalDay} per day in all; over a limit the answer is 429 with Retry-After. Results never carry YouTube view or like counts; every talk has its DharmaTube link (url) and its YouTube link (youtube). Cite the url. title_en and summary are written by AI. Restricted practice is never listed; a crisis message gets help text only.`,
    },
    servers: [{ url: `${site}/api/v1` }],
    paths: {
      '/search': op(
        'searchVideos',
        'search_videos',
        [
          str('q', 'What to find, as the person asked it, in any language.', { required: true }),
          tradition,
          str('school', 'A school slug (see /guide), e.g. thai-forest, chan, gelug.'),
          str('type', 'Only this kind of video.', { enum: TYPES }),
          str('spoken', 'Only talks spoken in this language (a code such as en, zh, th).'),
          str('channel', 'Only this channel: @handle, channel id or name.'),
          str('beginner', 'true = only talks for beginners and the foundations.', { enum: ['true', 'false'] }),
          str('since', 'Published on or after: YYYY-MM-DD, or 7d, 4w, 6m, 1y.'),
          limit(10),
        ],
        ok('SearchResult'),
      ),
      '/videos/{id}': op('getVideo', 'get_video', [str('id', '11-character video id.', { inPath: true })], ok('VideoDetail', notFound)),
      '/names/{name}': op('getName', 'get_name', [str('name', 'A name as written in any language, or a DharmaTube slug.', { inPath: true }), str('type', 'teacher, text, topic or practice.', { enum: NAME_TYPES }), limit(8, 12)], ok('Name', notFound)),
      '/names': op('listNames', 'list_names', [str('type', 'teacher, text, topic or practice.', { required: true, enum: NAME_TYPES }), tradition, str('q', 'Words in the name, in any language.'), limit(12)], ok('NameList')),
      '/channels/{channel}': op('getChannel', 'get_channel', [str('channel', '@handle, channel id or name.', { inPath: true }), limit(6, 12)], ok('ChannelDetail', notFound)),
      '/series/{id}': op('getSeries', 'get_series', [str('id', 'Series id.', { inPath: true }), limit(MAX_RESULTS)], ok('Series', notFound)),
      '/terms/{term}': op('defineTerm', 'define_term', [str('term', 'The term as written, any language or script.', { inPath: true })], ok('Term', notFound)),
      '/path': op('learningPath', 'learning_path', [str('topic', 'What to study.', { required: true })], ok('Path')),
      '/guide': op('libraryGuide', 'library_guide', [], ok('Guide')),
    },
    components: {
      schemas: {
        Video: {
          type: 'object',
          required: ['id', 'title', 'url', 'youtube'],
          properties: {
            id: { type: 'string' },
            title: { type: 'string', description: 'The title as on YouTube' },
            title_en: { type: 'string', description: 'English title, written by AI (when the original is not English)' },
            url: { type: 'string', description: 'DharmaTube page: cite this.' },
            youtube: { type: 'string' },
            channel: { type: 'string' },
            handle: { type: 'string' },
            published: { type: 'string', description: 'YYYY-MM-DD' },
            duration: { type: 'string', description: 'm:ss or h:mm:ss' },
            tradition: { type: 'string', enum: TRADITION_SLUGS },
            school: { type: 'string' },
            type: { type: 'string', enum: TYPES },
            level: { type: 'string', enum: [...LEVEL_WORDS] },
            spoken: { type: 'string', description: 'Spoken language code' },
            live: { type: 'string', enum: ['live', 'upcoming'] },
            starts: { type: 'string' },
            summary: { type: 'string', maxLength: SUMMARY_MAX, description: `Written by AI from the talk (${SUMMARY_LIST} characters in lists)` },
            why: { type: 'string', description: 'search_videos only: why it matched' },
            stage: { type: 'string', description: 'learning_path only' },
            step: { type: 'integer', description: 'learning_path only' },
            part: { type: 'integer', description: 'Part number in its series' },
          },
        },
        NameRef: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string', enum: NAME_TYPES }, slug: { type: 'string' }, url: { type: 'string' }, videos: { type: 'integer' } } },
        Channel: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            handle: { type: 'string' },
            id: { type: 'string' },
            url: { type: 'string' },
            youtube: { type: 'string' },
            tradition: { type: 'string' },
            school: { type: 'string' },
            content: { type: 'string', description: 'What the channel mostly posts' },
            band: { type: 'string', enum: ['featured', 'included', 'candidate'] },
            kind: { type: 'string' },
            language: { type: 'string' },
            region: { type: 'string' },
            videos: { type: 'integer', description: 'Talks in the library' },
            why_zh: { type: 'string', description: 'Why it is in the library (the editor’s note, in Chinese)' },
          },
        },
        SearchResult: { type: 'object', properties: { query: { type: 'string' }, search: { type: 'string' }, results: { type: 'array', maxItems: MAX_RESULTS, items: video }, ...help } },
        VideoDetail: {
          allOf: [
            video,
            {
              type: 'object',
              properties: {
                restricted: { type: 'boolean', description: 'A practice that needs empowerment or transmission: nothing else is given' },
                channel_url: { type: 'string' },
                subtitles: { type: 'array', items: { type: 'string' }, description: 'Subtitle languages on DharmaTube (codes only)' },
                ai_subtitles: { type: 'array', items: { type: 'string' }, description: 'Subtitle languages written by AI' },
                teachers: { type: 'array', items: nameRef },
                texts: { type: 'array', items: nameRef },
                topics: { type: 'array', items: nameRef },
                practices: { type: 'array', items: nameRef },
                series: { type: 'object' },
                related: { type: 'array', items: video },
              },
            },
          ],
        },
        Name: {
          allOf: [
            nameRef,
            {
              type: 'object',
              properties: {
                names: { type: 'object', additionalProperties: { type: 'string' }, description: 'Its name in the interface languages' },
                definition: { type: 'string' },
                traditions: { type: 'array', items: { type: 'object', properties: { tradition: { type: 'string' }, videos: { type: 'integer' } } } },
                top: { type: 'array', items: video },
                other_matches: { type: 'array', items: nameRef },
                ...help,
              },
            },
          ],
        },
        NameList: { type: 'object', properties: { type: { type: 'string' }, names: { type: 'array', maxItems: MAX_RESULTS, items: nameRef } } },
        ChannelDetail: { allOf: [{ $ref: '#/components/schemas/Channel' }, { type: 'object', properties: { best: { type: 'array', items: video } } }] },
        Series: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, url: { type: 'string' }, parts: { type: 'integer' }, parts_shown: { type: 'array', maxItems: MAX_RESULTS, items: video }, note: { type: 'string' } } },
        Term: {
          type: 'object',
          properties: {
            term: { type: 'string' },
            sanskrit: { type: 'string' },
            pali: { type: 'string' },
            renderings: { type: 'object', additionalProperties: { type: 'string' } },
            definition: { type: 'string', description: "The library glossary's short definition" },
            in_library: nameRef,
            talks: { type: 'array', items: video },
            ...help,
          },
        },
        Path: { type: 'object', properties: { topic: { type: 'string' }, series: { type: 'object' }, steps: { type: 'array', maxItems: 20, items: video }, thin: { type: 'boolean' }, page: { type: 'string' }, ...help } },
        Guide: { type: 'object' },
        Error: { type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } } },
        Limit: {
          type: 'object',
          properties: { error: { const: 'limit' }, scope: { type: 'string', enum: ['ip_minute', 'ip_day', 'global_day'] }, limit: { type: 'integer' }, retry_after_s: { type: 'integer' }, resets_at: { type: 'string' }, message: { type: 'string' } },
        },
      },
      responses: {
        BadRequest: { description: 'An argument could not be read; the message says what to send.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
        Limit: {
          description: 'Over a rate limit.',
          headers: { 'Retry-After': { description: 'Seconds to wait.', schema: { type: 'integer' } } },
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Limit' } } },
        },
        Busy: { description: 'Busy for a moment.', headers: { 'Retry-After': { schema: { type: 'integer' } } }, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    },
  }
}
