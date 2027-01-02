/**
 * ToolRegistry - Unified tool registry and dispatch
 * 
 * Single source of truth for ALL tools the LLM can use.
 * Registers tools from two sources:
 *   - "local" tools (in geo-agent: map control, dataset catalog) — executed in-process
 *   - "remote" tools (one or more MCP servers) — executed via the
 *     MCPClient of the server that listed them
 * 
 * Provides:
 *   - getToolsForLLM() → unified tools[] array in OpenAI function-calling format
 *   - executeTool(name, args) → dispatch to correct handler
 *   - isLocalTool(name) → for auto-approve logic
 *
 * Issue numbers (#NNN) refer to boettiger-lab/geo-agent, where this code was
 * developed before it moved here, unless another repo is named.
 */

import { errorKind } from './tool-failure.js';

/**
 * The argument names a tool call's SQL can arrive under, in order of
 * preference. One list, because four call sites each kept their own and
 * drifted: the registry and the export missed `sql`, and the chat panel took a
 * local `query` (geocode's place name) for SQL.
 *
 * Remote: mcp-data-server's two SQL tools name the argument differently —
 * `query` takes `sql_query`, `register_hex_tiles` takes `sql` — and each
 * accepts the other's name as an alias (mcp-data-server#321), so either can
 * arrive at either tool. `query` is an older spelling models still produce.
 * Local: `render_chart` and `filter_by_query` take `sql`; a local `query` is
 * not SQL.
 */
// The MCP tools that return dataset metadata rather than query rows. The MCP
// client gives them a short timeout and the agent a higher result cap.
export const METADATA_TOOLS = ['get_schema', 'get_stac_details', 'get_collection', 'browse_stac_catalog'];

// The remote tools that only read, so the agent may run several of them from
// one model turn at the same time (glen-harness#50). A remote tool not listed
// here, such as register_hex_tiles, which writes, runs in order with the local
// tools, unless its server marks it read-only (MCP's `readOnlyHint`). `query`
// is mcp-data-server's SQL tool; `read_rows` and `decide` are text-query's.
export const CONCURRENT_TOOLS = ['query', 'read_rows', 'decide', ...METADATA_TOOLS];

export const REMOTE_SQL_ARGS = ['sql_query', 'sql', 'query'];
export const LOCAL_SQL_ARGS = ['sql'];

/**
 * The SQL a tool call carries, and the argument it came in.
 *
 * @param {object} args - the call's parsed arguments
 * @param {boolean} remote - whether the tool runs on the MCP server
 * @returns {{key: string, sql: string}|null}
 */
export function sqlArg(args, remote) {
    if (!args || typeof args !== 'object') return null;
    for (const key of remote ? REMOTE_SQL_ARGS : LOCAL_SQL_ARGS) {
        const v = args[key];
        if (typeof v === 'string' && v.trim()) return { key, sql: v };
    }
    return null;
}

/**
 * Whether a tool result is a failure. The registry marks `success: true`
 * whenever a tool didn't throw, so a tool that reports its own failure has to
 * be read from its text:
 *
 *   - a registry error (`source: 'error'`, `success: false`)
 *   - an `Error…` string
 *   - mcp-data-server's `SQL Error: …`, which its query tools return rather
 *     than raise (#395: missing it kept the agent's repeat-failure guard from
 *     ever firing on SQL)
 *   - a tool's `{"success": false}` envelope
 *
 * One rule for the agent loop and the export, which kept separate copies and
 * drifted.
 *
 * @param {{success?: boolean, source?: string, result?: *}} r - a registry result or a recorded step
 * @returns {boolean}
 */
export function isFailedToolResult(r) {
    if (!r) return false;
    if (r.success === false || r.source === 'error') return true;
    const s = typeof r.result === 'string' ? r.result : '';
    return /^\s*(SQL\s+)?Error\b/.test(s) || /"success"\s*:\s*false/.test(s);
}

/**
 * What a remote tool's listing says of it in the session export
 * (glen-harness#22). A server marks a tool whose calls a reader would want to
 * run again, and the export then gives R and Python code for them:
 *
 *   "_meta": { "glen/export": { "call": true, "poll": {
 *       "tool": "get_sdm_result", "id": "run_id", "args": { "wait_seconds": 60 } } } }
 *
 * `poll` is for a tool that may answer `{"status": "running"}`: the tool to
 * ask for the result, the field of the answer that names the run (also that
 * tool's argument), and any other arguments, as single values.
 *
 * @param {object} tool - one entry of `tools/list`
 * @returns {{poll?: {tool: string, id: string, args: object}}|null}
 */
export function exportMark(tool) {
    const mark = tool?._meta?.['glen/export'];
    if (mark?.call !== true) return null;
    const p = mark.poll;
    if (typeof p?.tool !== 'string' || typeof p?.id !== 'string') return {};
    // the id goes into a comment in the code, so it must be a plain name
    if (!/^\w+$/.test(p.id)) return {};
    const args = Object.fromEntries(Object.entries(p.args || {})
        .filter(([k, v]) => k !== p.id && ['string', 'number', 'boolean'].includes(typeof v)));
    return { poll: { tool: p.tool, id: p.id, args } };
}

// Idempotent read tools whose result is a pure function of their args for the
// life of a session. Memoizing these (#281) skips duplicate round-trips *and*
// keeps repeated calls from re-growing the message suffix with byte-identical
// result blocks — which is exactly the non-cacheable tail that dominates
// prefill cost (#273). Deliberately excludes `query`: SQL results are large,
// arg-varied, and have different invalidation semantics.
const DEFAULT_MEMO_TOOLS = ['get_stac_details', 'get_collection', 'browse_stac_catalog', 'get_schema'];

/**
 * Stable JSON key so `{a:1, b:2}` and `{b:2, a:1}` produce the same memo key.
 * Recurses objects/arrays; scalars fall through to JSON.stringify.
 */
function canonicalize(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
    return '{' + Object.keys(value).sort()
        .map(k => JSON.stringify(k) + ':' + canonicalize(value[k]))
        .join(',') + '}';
}

/**
 * A local tool can succeed at the transport level (returns a string) while
 * reporting failure *inside* that string as `{"success": false, ...}` — e.g.
 * get_schema on an unknown dataset or an MCP outage. Don't memoize those, or a
 * transient failure poisons the session. Cheap prefix check before parsing.
 */
function reportsFailure(resultStr) {
    if (typeof resultStr !== 'string' || !resultStr.trimStart().startsWith('{')) return false;
    try {
        return JSON.parse(resultStr)?.success === false;
    } catch {
        return false;
    }
}

/** Which remote tools to register, from an allowlist, a blocklist or neither. */
function toolFilter(include, exclude) {
    const only = include ? new Set(include) : null;
    const skip = new Set(exclude || []);
    return (name) => (!only || only.has(name)) && !skip.has(name);
}

export class ToolRegistry {
    /**
     * @param {Object} [options]
     * @param {string[]} [options.memoTools] - Override the idempotent-read
     *   whitelist. Pass `[]` to disable memoization entirely.
     * @param {string[]} [options.concurrentTools] - Override the remote tools
     *   the agent may run at the same time (CONCURRENT_TOOLS). With an
     *   override only these do: a server's `readOnlyHint` is then ignored,
     *   since MCP annotations are the server's unverified claims. Pass `[]`
     *   to run every call in order.
     */
    constructor(options = {}) {
        /** @type {Map<string, ToolEntry>} */
        this.tools = new Map();
        /** Session-scoped memo cache for idempotent reads (#281). */
        this.memoCache = new Map();
        this.memoWhitelist = new Set(options.memoTools ?? DEFAULT_MEMO_TOOLS);
        this.concurrentTools = new Set(options.concurrentTools ?? CONCURRENT_TOOLS);
        this.trustReadOnlyHint = options.concurrentTools === undefined;
    }

    /**
     * Register a local tool (executed in-browser).
     * 
     * @param {Object} tool
     * @param {string} tool.name - Unique tool name
     * @param {string} tool.description - Description for the LLM
     * @param {Object} tool.inputSchema - JSON Schema for parameters
     * @param {Function} tool.execute - (args) => string | Object
     */
    registerLocal(tool) {
        if (this.tools.has(tool.name)) {
            console.warn(`[Tools] Overwriting tool: ${tool.name}`);
        }
        this.tools.set(tool.name, {
            ...tool,
            source: 'local',
        });
    }

    /**
     * Register remote MCP tools from one server.
     *
     * Several servers can register (#338). Each tool is owned by the client
     * that listed it, and calls route to that client. On a name collision
     * between servers, the server ranked first in the app's config wins: a
     * lower-ranked server's tool of the same name is skipped (logged), and a
     * higher-ranked server's tool replaces it. The shadowed tool does not
     * come back on its own if the winner later drops it; it returns when its
     * own server next reconnects.
     *
     * @param {Array} mcpTools - Tool definitions from MCPClient.getTools()
     * @param {MCPClient} mcpClient - Client instance for execution
     * @param {Function} [argsRewriter] - Optional (toolName, args) => args hook
     *   applied before forwarding to MCP. Used to inject cached STAC content
     *   inline for in-app calls (skips an upstream fetch).
     * @param {Object} [options]
     * @param {number} [options.rank=0] - the server's position in the app's
     *   config; lower wins collisions.
     * @param {string[]} [options.include] - register only these tools. MCP
     *   has no way for a client to ask a server for part of its tool list,
     *   so an app that wants some of a server's tools filters them here.
     * @param {string[]} [options.exclude] - register every tool but these.
     * @returns {number} how many tools were registered
     */
    registerRemote(mcpTools, mcpClient, argsRewriter = null, { rank = 0, include, exclude } = {}) {
        const keep = toolFilter(include, exclude);
        let count = 0;
        for (const tool of mcpTools) {
            if (!keep(tool.name)) continue;
            const held = this.tools.get(tool.name);
            if (held?.source === 'remote' && held.mcpClient !== mcpClient) {
                if ((held.rank ?? 0) <= rank) {
                    console.warn(`[Tools] Skipping remote tool ${tool.name}: already provided by an earlier MCP server`);
                    continue;
                }
                console.warn(`[Tools] Remote tool ${tool.name} replaces a later MCP server's tool of the same name`);
            }
            this.tools.set(tool.name, {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema || {
                    type: 'object',
                    properties: { sql_query: { type: 'string', description: 'SQL query' } },
                    required: ['sql_query']
                },
                source: 'remote',
                mcpClient,
                argsRewriter,
                rank,
                exportCall: exportMark(tool),
                readOnly: tool.annotations?.readOnlyHint === true,
                mayWrite: tool.annotations?.readOnlyHint === false
                    || tool.annotations?.destructiveHint === true,
            });
            count++;
        }
        // A listed name the server lacks is usually a typo or a renamed tool.
        const listed = new Set(mcpTools.map((t) => t.name));
        for (const name of include || []) {
            if (!listed.has(name)) console.warn(`[Tools] ${name} is in include but the MCP server does not list it`);
        }
        console.log(`[Tools] Registered ${count} remote tools`);
        return count;
    }

    /**
     * Drop remote tools from the registry. Use before re-registering after a
     * reconnect to avoid leaving stale entries when the server's tool list has
     * changed.
     *
     * @param {MCPClient} [mcpClient] - drop only this server's tools, so one
     *   server reconnecting leaves the others' in place. Omit to drop all.
     */
    clearRemote(mcpClient) {
        for (const [name, tool] of this.tools) {
            if (tool.source === 'remote' && (!mcpClient || tool.mcpClient === mcpClient)) {
                this.tools.delete(name);
            }
        }
    }

    /**
     * Get all tools formatted for the OpenAI Chat Completions API.
     * @returns {Array} tools[] array
     */
    getToolsForLLM() {
        return [...this.tools.values()].map(tool => ({
            type: 'function',
            function: {
                name: tool.name,
                description: tool.description,
                parameters: this.cleanSchema(tool.inputSchema),
            }
        }));
    }

    /**
     * Clean a JSON Schema to ensure compatibility with strict OpenAI tool schemas.
     * Some providers reject `anyOf`, extra keys, etc.
     */
    cleanSchema(schema) {
        if (!schema) return { type: 'object', properties: {}, required: [] };

        // Deep clone to avoid mutating originals
        const clean = JSON.parse(JSON.stringify(schema));

        // Ensure required fields exist
        if (!clean.type) clean.type = 'object';
        if (!clean.properties) clean.properties = {};

        // Replace `anyOf` with a simpler union (some models choke on anyOf)
        for (const [key, prop] of Object.entries(clean.properties || {})) {
            if (prop.anyOf) {
                // Pick the first concrete type, or fall back to object
                const first = prop.anyOf.find(a => a.type && a.type !== 'null') || { type: 'object' };
                clean.properties[key] = {
                    ...first,
                    description: prop.description || first.description || '',
                };
            }
        }

        return clean;
    }

    /**
     * Check if a tool is local (for auto-approve logic).
     */
    isLocal(name) {
        const tool = this.tools.get(name);
        return tool?.source === 'local';
    }

    /**
     * Whether calls to a tool may run at the same time as other such calls in
     * one model turn: a remote tool that only reads (glen-harness#50). Local
     * tools change app state, so they always run in order. A server's
     * `readOnlyHint: true` counts only when the host gave no concurrentTools
     * list; `readOnlyHint: false` or `destructiveHint: true` always counts.
     */
    runsConcurrently(name) {
        const tool = this.tools.get(name);
        if (tool?.source !== 'remote') return false;
        // A server that says its tool writes is believed even when the tool's
        // name is on the list: the list goes by name, whatever the server.
        if (tool.mayWrite) return false;
        return this.concurrentTools.has(name) || (this.trustReadOnlyHint && tool.readOnly);
    }

    /**
     * Execute a tool by name.
     * 
     * @param {string} name - Tool name
     * @param {Object} args - Tool arguments
     * @returns {Promise<ToolResult>}
     */
    async execute(name, args) {
        const tool = this.tools.get(name);
        if (!tool) {
            return {
                success: false,
                name,
                result: `Unknown tool: ${name}. Available tools: ${this.getNames().join(', ')}`,
                source: 'error',
            };
        }

        // Memoize idempotent reads on (name, canonical args) so a model that
        // re-issues the same metadata call gets a byte-identical result with no
        // MCP round-trip (#281). Keyed on the model-facing args (pre-rewriter),
        // so the argsRewriter's inline-STAC injection is skipped on a hit too.
        const memoKey = this.memoWhitelist.has(name)
            ? `${name}:${canonicalize(args ?? {})}`
            : null;
        if (memoKey && this.memoCache.has(memoKey)) {
            return { ...this.memoCache.get(memoKey), cached: true };
        }

        let result;
        let sent = false;   // the call went out, so an error is the server's or the network's
        const t0 = Date.now();
        try {
            if (tool.source === 'local') {
                const raw = await tool.execute(args);
                result = {
                    success: true,
                    name,
                    result: typeof raw === 'string' ? raw : JSON.stringify(raw),
                    source: 'local',
                };
            } else {
                // Remote MCP tool
                const finalArgs = tool.argsRewriter ? tool.argsRewriter(tool.name, args) : args;
                sent = true;
                const raw = await tool.mcpClient.callTool(tool.name, finalArgs);
                result = {
                    success: true,
                    name,
                    result: raw,
                    source: 'remote',
                    // the SQL that ran, after the host's rewriter filled it in (glen#668)
                    sqlQuery: sqlArg(finalArgs, true)?.sql ?? null,
                };
                // What the export needs to write the call as code (glen-harness#22):
                // the arguments as sent, and whether the server took a token, never the token.
                if (tool.exportCall) {
                    result.exportCall = tool.exportCall;
                    if (finalArgs !== args) result.sentArgs = finalArgs;
                    if (tool.mcpClient.headers?.Authorization) result.auth = true;
                }
            }
        } catch (error) {
            console.error(`[Tools] Error executing ${name}:`, error);
            return {
                success: false,
                name,
                result: `Error executing ${name}: ${error.message}`,
                source: 'error',
                failure: sent ? errorKind(error) : 'call',
                ms: Date.now() - t0,
                ...(tool.mcpClient?.serverUrl ? { server: tool.mcpClient.serverUrl } : {}),
            };
        }
        // How long the call took, and which server answered (glen-harness#24).
        result.ms = Date.now() - t0;
        if (tool.source !== 'local' && tool.mcpClient?.serverUrl) result.server = tool.mcpClient.serverUrl;

        // Only cache genuine successes — never a result that reports failure
        // inside its own payload, so a transient outage doesn't stick.
        if (memoKey && result.success && !reportsFailure(result.result)) {
            this.memoCache.set(memoKey, result);
        }
        return result;
    }

    /**
     * Drop the idempotent-read memo cache. Called on conversation reset so a
     * fresh session re-fetches metadata rather than serving a prior session's.
     */
    clearMemo() {
        this.memoCache.clear();
    }

    /**
     * Execute multiple tools in sequence.
     * @param {Array<{name: string, args: Object}>} calls
     * @returns {Promise<Array<ToolResult>>}
     */
    async executeAll(calls) {
        const results = [];
        for (const { name, args } of calls) {
            results.push(await this.execute(name, args));
        }
        return results;
    }

    /**
     * Get all registered tool names.
     */
    getNames() {
        return [...this.tools.keys()];
    }

    /**
     * Check if a tool exists.
     */
    has(name) {
        return this.tools.has(name);
    }
}
