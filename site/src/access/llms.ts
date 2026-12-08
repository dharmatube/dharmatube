// /llms.txt while agent access is on (AGENT_ACCESS, ./switch.ts). The file is public/llms.txt as it is: off, the Worker
// entry hands the request to the static assets untouched (ai/worker.ts), so nothing about it changes. On, the router
// sends the file with the access added (this function): one paragraph after the opening ones, a line among the main
// pages, a section "For AI agents" before "Please", and one line in "Please". The file itself never names the access,
// so turning the switch off restores it whole. While REPO_URL is set (lib/repo.ts) the router also adds one Source line
// to the main pages (llmsWithSource), with the access on or off. Tests: access.test.mjs ("llms.txt"), repo.test.mjs.
import { TOOL_NAMES } from './defs'
import type { Limits } from './limits'

/** The opening paragraph the access paragraph follows (the one about citing). */
const AFTER_PARAGRAPH = 'Cite a video with its DharmaTube link'
const MAIN_PAGES = '## Main pages'
const SECTION_BEFORE = '## Please'

/** The text of llms.txt while agent access is on (`text` = the file, `site` = the public origin). */
export function llmsWithAgents(text: string, site: string, limits: Pick<Limits, 'ipDay' | 'ipMinute'>): string {
  const paragraph = `AI agents can use DharmaTube directly: an MCP server at ${site}/mcp and the same tools as a JSON API at ${site}/api/v1 (described in ${site}/api/v1/openapi.json). Free, read-only, no key or account. How to connect: ${site}/agents`
  const section = [
    '## For AI agents',
    '',
    `- MCP server (Streamable HTTP, no sign-in, stateless): ${site}/mcp`,
    `- JSON API: ${site}/api/v1, described in ${site}/api/v1/openapi.json`,
    `- Tools: ${TOOL_NAMES.join(', ')}`,
    `- Limits: ${limits.ipMinute} tool calls a minute and ${limits.ipDay} a day per IP; over a limit the answer is 429 with Retry-After`,
    '- Results carry no YouTube view or like counts; every talk has its DharmaTube link and its YouTube link: cite the DharmaTube one',
    '- A crisis message gets help text only; practices that need empowerment or transmission are never listed',
    '',
  ]
  const lines = text.split('\n')
  const outLines: string[] = []
  let inMain = false
  let paragraphDone = false
  let mainDone = false
  let sectionDone = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('## ')) {
      // the main pages' list ends at the next heading: its agent line goes at the end of the list
      if (inMain && !mainDone) {
        while (outLines.length && outLines[outLines.length - 1] === '') outLines.pop()
        outLines.push(`- [For AI agents](${site}/agents): connect Claude, ChatGPT, Cursor or your own agent`, '')
        mainDone = true
      }
      inMain = line.trim() === MAIN_PAGES
      if (line.trim() === SECTION_BEFORE && !sectionDone) {
        outLines.push(...section)
        sectionDone = true
      }
    }
    outLines.push(line)
    if (!paragraphDone && line.startsWith(AFTER_PARAGRAPH)) {
      outLines.push('', paragraph)
      paragraphDone = true
    }
  }
  if (!sectionDone) outLines.push('', ...section)
  const body = outLines.join('\n').replace(/\n+$/, '\n')
  return `${body}- The agent tools are for looking things up, not for copying the library.\n`
}

/** llms.txt with the Source line while REPO_URL is set (lib/repo.ts): the last line of the main pages' list (after the
 *  agents' line when the access is on), or a list of its own at the end when the file has no such list. The file itself
 *  never names the repository, so emptying REPO_URL restores it whole. */
export function llmsWithSource(text: string, repo: string): string {
  const line = `- [Source](${repo}): the code (AGPL-3.0-or-later), the channel list and the glossary (CC BY-SA 4.0), open to everyone; how to take part`
  const lines = text.split('\n')
  const start = lines.findIndex((l) => l.trim() === MAIN_PAGES)
  if (start < 0) return `${text.replace(/\n+$/, '')}\n\n## Source\n\n${line}\n`
  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '))
  if (end < 0) end = lines.length
  let at = end
  while (at > start + 1 && lines[at - 1].trim() === '') at--
  lines.splice(at, 0, line)
  return lines.join('\n')
}
