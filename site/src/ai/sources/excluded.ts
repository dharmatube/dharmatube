// Teachers and groups the library leaves out (channels/excluded-teachers.jsonl, data/exclusions.jsonl, docs/STANDARD.md
// G6), kept out of outside sources too: the web must not bring back what the library chose not to carry.
//   EXCLUDED       names (any language, from each teacher's name_re) and the group around them
//   BLOCKED_HOSTS  their own sites, plus content farms the search should not lean on
//   doNotRecommend one short line for prompts (the web search and the curator)
//   mentionsExcluded / blockedHost  the filters web.ts applies to what comes back
// sources.test.mjs checks that every teacher in channels/excluded-teachers.jsonl is here. When the maintainers exclude a
// teacher or group, add them in both places.
// No imports and only erasable TypeScript.

export type Excluded = { name: string; re: RegExp; not?: RegExp; group?: string }

export const EXCLUDED: Excluded[] = [
  { name: 'Placeholder Teacher', re: /placeholder teacher|占位上师/i, not: /placeholder teacher the younger/i, group: 'Placeholder Sangha' },
  { name: 'Placeholder Group Leader (Placeholder Group)', re: /placeholder group leader|excluded placeholder|占位(?:僧[團团]|基金[會会])/i, group: 'Placeholder Group' },
]

/** Their own sites (and the sites of the groups around them). */
const EXCLUDED_HOSTS = [
  'excluded-placeholder.org',
  'excluded-placeholder.net',
]
/** Content farms and aggregators: not wrong to read, wrong to cite. */
const FARM_HOSTS = ['baike.baidu.com', 'zhidao.baidu.com', 'sohu.com', '163.com', 'sina.com.cn', 'kknews.cc', 'pinterest.com', 'quora.com']

export const BLOCKED_HOSTS = [...EXCLUDED_HOSTS, ...FARM_HOSTS]

/** host (any subdomain) is one we never cite. */
export function blockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return BLOCKED_HOSTS.some((b) => h === b || h.endsWith(`.${b}`))
}

/** The excluded teachers or groups a text names (the `not` veto applied). */
export function mentionsExcluded(text: string): Excluded[] {
  const s = String(text ?? '').normalize('NFC')
  return EXCLUDED.filter((t) => t.re.test(s) && !(t.not && t.not.test(s)))
}

/** For prompts: one line, the names and groups, no reasons (the reasons stay in the review notes). */
export function doNotRecommend(): string {
  const names = EXCLUDED.map((t) => (t.group ? `${t.name} (${t.group})` : t.name))
  return `Do not recommend, promote or link to these teachers or groups, or their centres, events or sites: ${names.join('; ')}. If the viewer asks about one of them by name, report only neutral, well-sourced facts in one or two sentences, with no endorsement and no link to their own sites.`
}
