// GET /agents: how to connect an AI agent to DharmaTube, in the eight interface languages (strings agents.* in
// src/i18n/*.json). Not in the site navigation; linked from /llms.txt while the access is on. Client steps as each
// client's own documentation gave them on 2026-11-21:
//   Claude (web, desktop)  support.claude.com/en/articles/11175166 "Getting started with custom connectors using remote
//                          MCP" (the connection is made from Anthropic's servers in every Claude app)
//   Claude Code            code.claude.com/docs/en/mcp ("claude mcp add --transport http <name> <url>", --scope)
//   ChatGPT                developers.openai.com/api/docs/guides/developer-mode ("Add custom MCP server", web only)
//   Cursor                 cursor.com/docs/context/mcp (~/.cursor/mcp.json, "url")
//   Codex                  learn.chatgpt.com/docs/extend/mcp (~/.codex/config.toml, [mcp_servers.<name>] url)
//   VS Code                code.visualstudio.com/docs/copilot/customization/mcp-servers ("MCP: Add Server", HTTP)
//   Claude API             platform.claude.com/docs/en/agents-and-tools/mcp-connector (mcp_servers + mcp_toolset)
//   OpenAI API             developers.openai.com/api/docs/guides/tools-connectors-mcp (tools: type "mcp")
// The products' own button and menu names stay in English (they are the products' words). What the page says about the
// tools and the limits must stay true of ./defs.ts, ./limits.ts and ./shape.ts.
import { raw } from 'hono/html'
import type { T } from '../i18n'
import { PageHead, rich } from '../views/components'
import { MAX_RESULTS, TOOLS } from './defs'
import type { Limits } from './limits'
import { openapi } from './openapi'
import { SUMMARY_MAX } from './shape'

const CSS = `
.agents .prose { max-width: 760px; }
.agents h2 { margin: 36px 0 12px; font-size: 20px; }
.agents h3 { margin: 22px 0 8px; font-size: 16px; }
.agents ol, .agents ul { margin: 0 0 14px 22px; color: var(--text-2); line-height: 1.6; }
.agents li { margin-bottom: 4px; }
.agents pre { margin: 8px 0 16px; padding: 12px 14px; overflow-x: auto; border-radius: var(--radius-s); background: var(--bg-2); font: 13px/1.5 var(--font-mono); color: var(--text); }
.agents code { font-family: var(--font-mono); font-size: 0.92em; }
.agents p code, .agents li code, .agents td code { padding: 1px 5px; border-radius: 5px; background: var(--fill); }
.agents .endpoint { font-size: 17px; font-weight: 600; }
.agents .endpoint code { padding: 4px 8px; user-select: all; }
.agents table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 14px; }
.agents th, .agents td { padding: 8px 10px 8px 0; border-bottom: 1px solid var(--separator); text-align: start; vertical-align: top; color: var(--text-2); }
.agents th { color: var(--text); font-weight: 600; }
.agents td:first-child { white-space: nowrap; }
`

export const AgentsHead = () => <style>{raw(CSS)}</style>

/** A block a person pastes somewhere. tabindex: a long line scrolls sideways, and the keyboard can scroll only what it
 *  can focus. Code is never translated. */
const Code = ({ children }: { children: string }) => (
  <pre tabindex={0} translate="no">
    <code>{children}</code>
  </pre>
)
const C = ({ children }: { children: string }) => <code translate="no">{children}</code>
const B = ({ children }: { children: string }) => <strong>{children}</strong>

/** tool name -> its GET path, read from the OpenAPI description (./openapi.ts), so the table cannot drift from it. */
function httpPaths(site: string, limits: Limits): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [path, item] of Object.entries(openapi(site, limits).paths)) out[item.get.summary.replace(/ /g, '_')] = `/api/v1${path}`
  return out
}

export const AgentsPage = ({ t, site, limits, lang, repo }: { t: T; site: string; limits: Limits; lang: string; repo?: string }) => {
  const mcp = `${site}/mcp`
  const paths = httpPaths(site, limits)
  const n = (x: number) => x.toLocaleString(lang)
  const cursorJson = JSON.stringify({ mcpServers: { dharmatube: { url: mcp } } }, null, 2)
  const codexToml = `[mcp_servers.dharmatube]\nurl = "${mcp}"`
  const claudeApiJson = [`"mcp_servers": [{ "type": "url", "url": "${mcp}", "name": "dharmatube" }],`, `"tools": [{ "type": "mcp_toolset", "mcp_server_name": "dharmatube" }]`].join('\n')
  const openaiApiJson = `"tools": [{ "type": "mcp", "server_label": "dharmatube", "server_url": "${mcp}", "require_approval": "never" }]`
  const openapiLink = <a href="/api/v1/openapi.json">/api/v1/openapi.json</a>
  return (
    <div class="agents">
      <PageHead title={t('agents.title')} kicker={t('agents.kicker')} />
      <div class="prose">
        <p>{t('agents.intro')}</p>
        <p>{t('agents.what')}</p>
        <p class="endpoint">
          <C>{mcp}</C>
        </p>
        <p>{rich(t('agents.server', { n: TOOLS.length }), { api: <C>/api/v1</C>, openapi: openapiLink })}</p>

        <h2>{t('agents.connect')}</h2>

        <h3>{t('agents.claude.h')}</h3>
        <ol>
          <li>{rich(t('agents.claude.1'), { a: <B>Customize › Connectors</B>, b: <B>+ Add</B>, c: <B>Add custom connector</B> })}</li>
          <li>{rich(t('agents.claude.2'), { url: <C>{mcp}</C>, b: <B>Continue</B> })}</li>
          <li>{rich(t('agents.claude.3'), { a: <B>No sign in</B>, b: <B>Continue</B>, c: <B>Add</B> })}</li>
          <li>{rich(t('agents.claude.4'), { a: <B>+</B>, b: <B>Connectors</B> })}</li>
        </ol>
        <p>{rich(t('agents.claude.team'), { a: <B>Organization settings › Connectors › Add › Custom › Web</B>, b: <B>Connect</B> })}</p>

        <h3>Claude Code</h3>
        <Code>{`claude mcp add --transport http dharmatube ${mcp}`}</Code>
        <p>{rich(t('agents.code.p'), { a: <C>--scope user</C>, b: <C>--scope project</C>, c: <C>.mcp.json</C>, d: <C>claude mcp list</C> })}</p>

        <h3>{t('agents.chatgpt.h')}</h3>
        <ol>
          <li>{rich(t('agents.chatgpt.1'), { a: <a href="https://chatgpt.com/plugins">chatgpt.com/plugins</a>, b: <B>Add custom MCP server</B> })}</li>
          <li>{rich(t('agents.chatgpt.2'), { url: <C>{mcp}</C>, a: <B>No authentication</B> })}</li>
          <li>{rich(t('agents.chatgpt.3'), { a: <C>@</C> })}</li>
        </ol>
        <p>{t('agents.chatgpt.note')}</p>

        <h3>Cursor</h3>
        <p>{rich(t('agents.cursor.p'), { a: <C>~/.cursor/mcp.json</C>, b: <C>.cursor/mcp.json</C> })}</p>
        <Code>{cursorJson}</Code>

        <h3>Codex</h3>
        <p>{rich(t('agents.codex.p'), { a: <C>~/.codex/config.toml</C>, b: <C>codex mcp list</C> })}</p>
        <Code>{codexToml}</Code>

        <h3>VS Code</h3>
        <p>{rich(t('agents.vscode.p'), { a: <B>MCP: Add Server</B>, b: <B>HTTP (HTTP or Server-Sent Events)</B>, url: <C>{mcp}</C> })}</p>

        <h3>{t('agents.own.h')}</h3>
        <p>{rich(t('agents.own.claude'), { a: <C>anthropic-beta: mcp-client-2025-11-20</C> })}</p>
        <Code>{claudeApiJson}</Code>
        <p>{t('agents.own.openai')}</p>
        <Code>{openaiApiJson}</Code>
        <p>{t('agents.own.any')}</p>

        <h3>{t('agents.http.h')}</h3>
        <Code>{[`curl '${site}/api/v1/search?q=heart+sutra&limit=5'`, `curl '${site}/api/v1/names/ajahn-chah'`, `curl '${site}/api/v1/path?topic=metta'`].join('\n')}</Code>
        <p>{rich(t('agents.http.p'), { a: <a href="/api/v1/openapi.json">{t('agents.http.link')}</a> })}</p>

        <h2>{t('agents.tools.h')}</h2>
        <table>
          <thead>
            <tr>
              <th>{t('agents.tools.tool')}</th>
              <th>{t('agents.tools.what')}</th>
            </tr>
          </thead>
          <tbody>
            {TOOLS.map((x) => (
              <tr>
                <td>
                  <C>{x.name}</C>
                </td>
                <td>
                  {t(`agents.tool.${x.name}`)}
                  {paths[x.name] && (
                    <>
                      {' '}
                      {t('agents.tools.http')} <C>{`GET ${paths[x.name]}`}</C>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>{t('agents.back.h')}</h2>
        <ul>
          <li>{t('agents.back.links')}</li>
          <li>{t('agents.back.fields', { n: SUMMARY_MAX })}</li>
          <li>{t('agents.back.ai')}</li>
          <li>{t('agents.back.counts')}</li>
          <li>{t('agents.back.max', { n: MAX_RESULTS })}</li>
          <li>{t('agents.back.read')}</li>
        </ul>

        <h2>{t('agents.care.h')}</h2>
        <ul>
          <li>{t('agents.care.crisis')}</li>
          <li>{t('agents.care.restricted')}</li>
          <li>{t('agents.care.left')}</li>
        </ul>

        <h2>{t('agents.limits.h')}</h2>
        <ul>
          <li>{t('agents.limits.rate', { minute: n(limits.ipMinute), day: n(limits.ipDay), all: n(limits.globalDay) })}</li>
          <li>{t('agents.limits.shared')}</li>
          <li>{rich(t('agents.limits.over'), { h: <C>Retry-After</C> })}</li>
          <li>{t('agents.limits.cache')}</li>
          <li>{t('agents.limits.copy')}</li>
        </ul>

        <h2>{t('agents.privacy.h')}</h2>
        <p>{rich(t('agents.privacy.p'), { a: <a href="/privacy">{t('agents.privacy.link')}</a> })}</p>
        {repo && (
          <p>
            {rich(t('agents.source'), {
              a: (
                <a href={repo} rel="noopener">
                  {repo.replace(/^https:\/\//, '')}
                </a>
              ),
            })}
          </p>
        )}
      </div>
    </div>
  )
}
