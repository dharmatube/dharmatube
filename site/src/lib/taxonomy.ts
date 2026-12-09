// The library's taxonomy in one place: its traditions, the schools of each, the content types of channels, and the home
// page's shelves built from them.
// pipeline/taxonomy.py is the source (the pipeline files every channel with it); this is the Worker's copy, and
// taxonomy.test.mjs fails when the two disagree, or when an interface language has no name for one of them
// (tradition.<slug>, school.<slug>, content.<slug> in src/i18n/*.json), or when the browser's own copies of the traditions
// (public/state.js FOLLOW_RE, public/ai.js trad_<slug>) differ. A library for another faith changes both files and the
// names (docs/BUILD-YOUR-OWN.md).

/** Traditions, in display order. `pan` (across traditions) holds what belongs to no one tradition: it has a page of its
 *  own but no navigation item, and a talk or entity without a tradition is counted there. */
export const TRADITIONS = ['theravada', 'mahayana', 'vajrayana', 'secular', 'pan'] as const
export type Tradition = (typeof TRADITIONS)[number]
export const isTradition = (v: unknown): v is Tradition => typeof v === 'string' && (TRADITIONS as readonly string[]).includes(v)
/** The tradition that stands for "across traditions". */
export const ACROSS_TRADITIONS = 'pan'
/** Traditions as navigation, in display order: every tradition but `pan`. */
export const NAV_TRADITIONS = TRADITIONS.filter((x) => x !== ACROSS_TRADITIONS)

/** The two-line taxonomy; pipeline/taxonomy.py is the source. School slug -> its tradition, in display order.
 *  A channel's school may be NULL: it belongs to its tradition but to no single school (shown as 综合 / General). */
export const SCHOOLS: Record<string, string> = {
  'thai-forest': 'theravada', 'thai-lao': 'theravada', myanmar: 'theravada', 'sri-lanka': 'theravada', cambodia: 'theravada',
  'south-asia': 'theravada', 'theravada-global': 'theravada', insight: 'theravada',
  chan: 'mahayana', 'pure-land': 'mahayana', 'chinese-doctrinal': 'mahayana', humanistic: 'mahayana',
  'japanese-zen': 'mahayana', 'japanese-pure-land': 'mahayana', 'shingon-tendai': 'mahayana', nichiren: 'mahayana',
  korean: 'mahayana', won: 'mahayana', 'plum-village': 'mahayana', vietnamese: 'mahayana',
  nyingma: 'vajrayana', kagyu: 'vajrayana', sakya: 'vajrayana', gelug: 'vajrayana', 'jonang-rime': 'vajrayana', bon: 'vajrayana', himalaya: 'vajrayana',
  secular: 'secular', navayana: 'pan', 'new-regions': 'pan', cross: 'pan',
}
export const isSchool = (v: unknown): v is string => typeof v === 'string' && Object.hasOwn(SCHOOLS, v)
export const schoolsOf = (tradition: string) => Object.keys(SCHOOLS).filter((s) => SCHOOLS[s] === tradition)
/** What a channel mostly posts. `teaching` is the default and is not shown as a pill. */
export const CONTENTS = ['teaching', 'meditation', 'canon', 'academic', 'science', 'media', 'talk', 'chant', 'art', 'beginner', 'care']
export const isContent = (v: unknown): v is string => typeof v === 'string' && CONTENTS.includes(v)
/** The pipeline's channel layers, best first. Internal: they order lists, and are never shown, named or returned. */
export const LAYERS = ['core', 'major', 'listed', 'watch']

/** A home shelf: a ranked list of one tradition, of some schools or of some content types. */
export type HomeSectionSpec = {
  key: string // i18n home.sec.<key>
  schools?: string[]
  contents?: string[]
  tradition?: string
  href: string // "More" link
}

/** The home shelves, in page order (i18n home.sec.<key>). Each shelf is a ranked() list, at most one video per channel;
 *  a shelf with no talks is left out of the page. */
export const HOME_SECTIONS: HomeSectionSpec[] = [
  { key: 'theravada', tradition: 'theravada', href: '/tradition/theravada' },
  { key: 'mahayana', schools: ['chan', 'pure-land', 'chinese-doctrinal', 'humanistic'], href: '/tradition/mahayana' },
  { key: 'vajrayana', tradition: 'vajrayana', href: '/tradition/vajrayana' },
  { key: 'east_asia', schools: ['japanese-zen', 'japanese-pure-land', 'shingon-tendai', 'nichiren', 'korean', 'won', 'plum-village', 'vietnamese'], href: '/browse' },
  { key: 'secular', tradition: 'secular', href: '/tradition/secular' },
  { key: 'study', contents: ['academic', 'canon'], href: '/c/lecture' }, // the shelf is channel-level; More opens the per-video line
]
