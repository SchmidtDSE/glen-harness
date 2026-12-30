/**
 * MCPClient - Standalone MCP transport wrapper
 * 
 * Manages the connection to an MCP server: remote over Streamable HTTP by
 * default, or over any MCP transport the caller supplies (e.g. a
 * PostMessageTransport to a server running in a Web Worker).
 * Handles: connect, lazy reconnect on failure, callTool, listTools, readResource.
 * 
 * No knowledge of SQL, LLMs, or the DOM — pure transport.
 *
 * Issue numbers (#NNN) refer to boettiger-lab/geo-agent, where this code was
 * developed before it moved here, unless another repo is named.
 */

// Vendored, pre-bundled SDK (see src/vendor/README.md). Imported by relative
// path on purpose: the app is served straight from jsDelivr with no bundler, so
// a bare specifier would need an importmap pointing at a third-party ESM host —
// and a static import of an unreachable host white-screens the whole app (#343).
import { Client, StreamableHTTPClientTransport } from './vendor/mcp-sdk.js';
import { METADATA_TOOLS } from './tool-registry.js';

// A visitor's MCP token (glen#442); re-exported for hosts that connect here.
export { STORAGE_KEY_MCP_TOKEN, userTokenApplies, withUserToken, isMcpAuthError, loadMcpToken } from './mcp-token.js';

// How long a tool call may wait for its response. Metadata lookups answer in
// seconds, so a lost response to one should cost a short wait and one retry,
// not the 10 minutes a heavy query may need (glen-harness#20). Override per
// tool with the `toolTimeoutsMs` option.
export const DEFAULT_TOOL_TIMEOUT_MS = 600000;
export const METADATA_TOOL_TIMEOUT_MS = 30000;
export { METADATA_TOOLS };

// The SDK's request-timeout error (`McpError`, code -32001, "Request timed out").
const isTimeoutError = (error) =>
    error?.code === -32001 || /timed? ?out/i.test(error?.message || '');

export class MCPClient {
    /**
     * @param {string} serverUrl - Streamable HTTP endpoint of the MCP server.
     *   With `options.transport` it is only a label for logs.
     * @param {Object} [headers] - Sent on every request (e.g. Authorization)
     * @param {Object} [options]
     * @param {{name: string, version: string}} [options.clientInfo] - How this
     *   client identifies itself in the MCP handshake.
     * @param {() => Object} [options.transport] - Returns a fresh MCP transport
     *   for each connect (and reconnect), in place of Streamable HTTP.
     * @param {Object<string, number>} [options.toolTimeoutsMs] - Per-tool response
     *   timeouts in ms. Defaults: METADATA_TOOL_TIMEOUT_MS for METADATA_TOOLS,
     *   DEFAULT_TOOL_TIMEOUT_MS for the rest.
     */
    constructor(serverUrl, headers = {}, options = {}) {
        this.serverUrl = serverUrl;
        this.headers = headers;
        this.clientInfo = options.clientInfo ?? { name: 'glen-harness', version: '0.16.1' };
        this.transportFactory = options.transport ?? null;
        this.toolTimeoutsMs = {
            ...Object.fromEntries(METADATA_TOOLS.map(n => [n, METADATA_TOOL_TIMEOUT_MS])),
            ...(options.toolTimeoutsMs || {}),
        };
        this.client = null;
        this.connected = false;
        this.tools = [];
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 3;
        // The attempt budget caps a single burst of failures, but it must not
        // latch forever — after this much quiet time, the next attempt gets a
        // fresh budget so a transient outage can't permanently disable MCP.
        this.reconnectResetMs = 30000;
        this.lastReconnectTime = 0;
        this._connectPromise = null;
        this._reconnecting = null;
        this._onReconnect = null;
    }

    /**
     * Replace the request headers (a new auth token, SchmidtDSE/glen#442).
     * Drops the current connection and resets the retry budget, so the next
     * connect() or reconnect() uses the new headers straight away.
     */
    async setHeaders(headers = {}) {
        this.headers = headers;
        this.connected = false;
        this.reconnectAttempts = 0;
        this.lastReconnectTime = 0;
        const old = this.client;
        this.client = null;
        if (old) {
            try { await old.close(); } catch { /* ignore */ }
        }
    }

    /**
     * Register a callback that fires after a successful reconnect (not on
     * initial connect). Receives the freshly-listed tools array so the
     * consumer can refresh its registry.
     *
     * @param {(tools: Array) => void | Promise<void>} cb
     */
    setOnReconnect(cb) {
        this._onReconnect = cb;
    }

    /**
     * Connect to the MCP server. Safe to call multiple times.
     */
    async connect() {
        if (this.connected && this.client) return;

        // Deduplicate parallel connect calls
        if (this._connectPromise) return this._connectPromise;
        this._connectPromise = this._doConnect();
        try {
            await this._connectPromise;
        } finally {
            this._connectPromise = null;
        }
    }

    async _doConnect() {
        try {
            console.log('[MCP] Auth header present:', !!this.headers['Authorization'], 'URL:', this.serverUrl);
            const transport = this.transportFactory
                ? this.transportFactory()
                : new StreamableHTTPClientTransport(new URL(this.serverUrl), {
                    requestInit: { headers: this.headers }
                });
            this.client = new Client(
                this.clientInfo,
                { capabilities: {} }
            );
            await this.client.connect(transport);

            // Cache available tools BEFORE flipping `connected`. The flag is the
            // short-circuit for connect()/ensureConnected(); if it went true here
            // (transport up) but the tool list were still empty, a concurrent
            // connect() would short-circuit and a getTools() reader would see []
            // — registering zero remote tools with no error, no fallback, and no
            // reconnect to recover (the silent MCP-tools-missing boot). Populate
            // the cache first so `connected === true` always implies tools ready.
            const response = await this.client.listTools();
            this.tools = response.tools || [];
            this.connected = true;
            this.reconnectAttempts = 0;
            console.log('[MCP] Connected. Tools:', this.tools.map(t => t.name));
        } catch (error) {
            this.connected = false;
            this.client = null;
            console.error('[MCP] Connection failed:', error.message);
            throw error;
        }
    }

    /**
     * Ensure connection is alive; reconnect if needed.
     * Called lazily before any operation.
     */
    async ensureConnected() {
        // Trust the `connected` flag rather than probing with a listTools()
        // round trip on every operation — that probe added a full request to
        // each callTool/listPrompts/getPrompt, multiplying boot latency. A
        // genuinely stale connection is caught by callTool's reconnect-and-retry
        // branch (the only frequent, long-lived op); boot-time prompt reads run
        // right after a fresh connect, so they're never stale.
        if (this.connected && this.client) return;
        await this.reconnect();
    }

    /**
     * Reconnect with exponential backoff. Calls that fail together, such as a
     * turn's concurrent queries when the server restarts, share one reconnect
     * rather than each closing the client another has just opened
     * (glen-harness#50).
     */
    reconnect() {
        if (!this._reconnecting) {
            this._reconnecting = this._doReconnect().finally(() => { this._reconnecting = null; });
        }
        return this._reconnecting;
    }

    async _doReconnect() {
        const now = Date.now();
        // A fresh attempt after a quiet period gets a clean budget. Rapid
        // retries within one burst still hit the cap (no hammering), but a
        // user action after the outage clears retries instead of failing.
        if (now - this.lastReconnectTime > this.reconnectResetMs) {
            this.reconnectAttempts = 0;
        }
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            // Not counted as an attempt: a caller that keeps asking would
            // otherwise put the end of the quiet period off for ever (#54).
            const err = new Error('MCP server temporarily unavailable. Please try again in a moment.');
            err.unavailable = true;
            throw err;
        }
        this.lastReconnectTime = now;

        this.reconnectAttempts++;
        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts - 1), 5000);
        console.log(`[MCP] Reconnect attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts} (delay: ${delay}ms)...`);

        // Close stale client
        if (this.client) {
            try { await this.client.close(); } catch { /* ignore */ }
            this.client = null;
        }

        await new Promise(r => setTimeout(r, delay));
        await this.connect();

        if (this._onReconnect) {
            try {
                await this._onReconnect(this.tools);
            } catch (err) {
                console.warn('[MCP] onReconnect callback threw:', err.message);
            }
        }
    }

    /**
     * Get the list of tools from the MCP server (synchronous, from cache).
     * @returns {Array} Tool definitions with name, description, inputSchema
     */
    getTools() {
        return this.tools;
    }

    /**
     * Fetch the list of tools from the MCP server (async).
     * Ensures connection and refreshes cache.
     * @returns {Promise<Array>} Tool definitions
     */
    async listTools() {
        await this.ensureConnected();
        const response = await this.client.listTools();
        this.tools = response.tools || [];
        return this.tools;
    }

    /** The response timeout for a tool, in ms. */
    toolTimeoutMs(name) {
        const ms = this.toolTimeoutsMs[name];
        return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TOOL_TIMEOUT_MS;
    }

    /**
     * Call an MCP tool by name with arguments.
     * Handles reconnection transparently: after a connection error or a
     * timeout it reconnects and tries once more. Each call's start, end and
     * duration are logged to the console with the server's URL, so a stalled
     * call can be traced (glen-harness#24).
     *
     * @param {string} name - Tool name (e.g., 'query')
     * @param {Object} args - Tool arguments (e.g., { sql_query: '...' })
     * @returns {string} Text result from the tool
     */
    async callTool(name, args) {
        await this.ensureConnected();
        const client = this.client;
        const timeout = this.toolTimeoutMs(name);
        const t0 = Date.now();
        console.info(`[MCP] ${name} → ${this.serverUrl} (timeout ${Math.round(timeout / 1000)}s)`);

        try {
            const text = await this._callOnce(name, args, timeout);
            console.info(`[MCP] ${name} ← ${Date.now() - t0} ms`);
            this.reconnectAttempts = 0;
            return text;
        } catch (error) {
            const timedOut = isTimeoutError(error);
            // Another call's reconnect closed the client this call was waiting
            // on, which the SDK reports as "Connection closed" (#50). The call
            // itself may have been fine, so it runs again on the new client.
            const replaced = this.client !== client;
            // If it's a connection error or the response never came, try once more after reconnect
            const isConnectionError = timedOut || replaced ||
                error.message?.includes('Connection closed') ||
                error.message?.includes('fetch') ||
                error.message?.includes('network') ||
                error.name === 'TypeError';

            if (isConnectionError) {
                console.warn(`[MCP] ${name} ${timedOut ? 'got no response' : `failed (${error.message})`}`
                    + ` after ${Date.now() - t0} ms; reconnecting to retry once`);
                // Another call may already have reconnected after the same
                // outage: then retry on its client rather than reconnecting
                // again.
                if (this.client === client) this.connected = false;
                await this.ensureConnected();
                const t1 = Date.now();
                const text = await this._callOnce(name, args, timeout);
                console.info(`[MCP] ${name} ← ${Date.now() - t1} ms on retry (${Date.now() - t0} ms in all)`);
                return text;
            }

            console.warn(`[MCP] ${name} failed after ${Date.now() - t0} ms: ${error.message}`);
            throw error;
        }
    }

    async _callOnce(name, args, timeout) {
        const result = await this.client.callTool({ name, arguments: args }, undefined, { timeout });
        if (result.content && result.content.length > 0) {
            const text = result.content[0].text;
            if (!text || text.trim() === '') {
                return 'Query executed successfully but returned no data.';
            }
            return text;
        }
        throw new Error('No content in MCP response');
    }

    /**
     * Read an MCP resource by URI.
     * @param {string} uri - Resource URI (e.g., 'catalog://list')
     * @returns {string} Resource content
     */
    async readResource(uri) {
        await this.ensureConnected();
        const result = await this.client.readResource({ uri });
        return result?.contents?.[0]?.text || '';
    }

    /**
     * List available MCP resources.
     * @returns {Array} Resource definitions
     */
    async listResources() {
        await this.ensureConnected();
        const result = await this.client.listResources();
        return result?.resources || [];
    }

    /**
     * List available MCP prompts.
     * @returns {Array} Prompt definitions
     */
    async listPrompts() {
        await this.ensureConnected();
        const result = await this.client.listPrompts();
        return result?.prompts || [];
    }

    /**
     * Get an MCP prompt by name.
     * @param {string} name - Prompt name (e.g., 'geospatial-analyst')
     * @param {Object} [args] - Optional prompt arguments
     * @returns {string} Prompt content (concatenated message text)
     */
    async getPrompt(name, args = {}) {
        await this.ensureConnected();
        const result = await this.client.getPrompt({ name, arguments: args });
        const messages = result?.messages || [];
        return messages.map(m => m.content?.text || '').join('\n\n');
    }

    /**
     * Disconnect and clean up.
     */
    async disconnect() {
        if (this.client) {
            try { await this.client.close(); } catch { /* ignore */ }
        }
        this.client = null;
        this.connected = false;
    }

    /**
     * Check if currently connected.
     */
    get isConnected() {
        return this.connected;
    }
}
