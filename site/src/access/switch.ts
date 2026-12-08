// The agent access switch (AGENT_ACCESS in wrangler.jsonc), in a module of its own so index.tsx and the Worker entry can
// ask it without loading the access router.
// "1" = on: the MCP server at /mcp, the JSON API at /api/v1/*, the /agents page and the agent section of /llms.txt.
// Anything else (the default "0") = off: those addresses answer exactly as they did before the access existed (the
// site's 404 page, the API's JSON 404) and /llms.txt is the file as it is.
export const accessOn = (env: { AGENT_ACCESS?: string }) => (env.AGENT_ACCESS ?? '0').trim() === '1'

/** The addresses the access serves with its own limits and its own D1 guard (access/router.tsx): while the switch is on,
 *  index.tsx leaves them out of the per-visitor limits and the site guard it applies to every other request. */
export const isAgentPath = (path: string) => path === '/mcp' || path === '/mcp/' || path === '/api/v1' || path.startsWith('/api/v1/')
