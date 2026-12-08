// The public source repository: var REPO_URL (wrangler.jsonc). Empty, the default, means the repository is not public:
// no page names it, and every page, /llms.txt and /.well-known/security.txt are exactly what they were without it.
// Set ("https://github.com/dharmatube/dharmatube"): a "Source" link in every page's footer (views/layout.tsx), a
// paragraph on /about saying the code, the channel list and the glossary are open (views/pages.tsx), a line on /agents
// (access/page.tsx), a Source line among the main pages of /llms.txt (access/llms.ts) and a Policy line in
// security.txt (index.tsx). The edge cache key leaves it out: a kept copy shows the link once it is rendered again (5
// minutes; video pages 6 hours), so setting it never empties the cache at once. Only an https address is taken;
// anything else counts as empty. A deployment that runs a changed copy of this code for others sets it to that copy's
// source (the AGPL asks it to offer the source to the people who use it).

export function repoUrl(env: { REPO_URL?: string }): string | undefined {
  const v = (env.REPO_URL ?? '').trim()
  if (!v) return undefined
  try {
    const u = new URL(v)
    if (u.protocol !== 'https:' || !u.hostname) return undefined
    return u.href.replace(/\/+$/, '')
  } catch {
    return undefined
  }
}
