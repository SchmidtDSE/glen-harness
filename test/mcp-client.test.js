import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const clientInstances = [];

const buildClientInstance = () => ({
    connect: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    listTools: vi.fn(async () => ({ tools: [{ name: 'query' }] })),
    callTool: vi.fn(async () => ({ content: [{ text: 'ok' }] })),
    readResource: vi.fn(async () => ({ contents: [{ text: 'res-text' }] })),
    listResources: vi.fn(async () => ({ resources: [{ uri: 'r1' }] })),
    listPrompts: vi.fn(async () => ({ prompts: [{ name: 'p1' }] })),
    getPrompt: vi.fn(async () => ({ messages: [{ content: { text: 'hi' } }, { content: { text: 'there' } }] })),
});

// Mock the vendored bundle, not the npm specifier — src/mcp-client.js imports
// './vendor/mcp-sdk.js' by relative path (#343). Both symbols come from the one
// module now, so a single mock factory covers them.
vi.mock('../src/vendor/mcp-sdk.js', () => ({
    Client: vi.fn(),
    StreamableHTTPClientTransport: vi.fn(),
}));

const { MCPClient, METADATA_TOOL_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS } = await import('../src/mcp-client.js');
const { Client } = await import('../src/vendor/mcp-sdk.js');

const lastClient = () => clientInstances[clientInstances.length - 1];

// Quiet stdout — `[MCP] ...` console.log spam from each connect makes scrolling logs painful.
let consoleSpies;

beforeEach(() => {
    clientInstances.length = 0;
    Client.mockReset();
    Client.mockImplementation(() => {
        const instance = buildClientInstance();
        clientInstances.push(instance);
        return instance;
    });
    consoleSpies = [
        vi.spyOn(console, 'log').mockImplementation(() => {}),
        vi.spyOn(console, 'warn').mockImplementation(() => {}),
        vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
});
afterEach(() => {
    consoleSpies.forEach(s => s.mockRestore());
});

describe('MCPClient connect', () => {
    it('identifies itself as glen-harness unless given clientInfo', async () => {
        const { Client } = await import('../src/vendor/mcp-sdk.js');
        await new MCPClient('https://mcp.example/mcp').connect();
        expect(Client.mock.calls.at(-1)[0]).toEqual({ name: 'glen-harness', version: '0.15.0' });
        await new MCPClient('https://mcp.example/mcp', {}, { clientInfo: { name: 'geo-chat-client', version: '2.0.0' } }).connect();
        expect(Client.mock.calls.at(-1)[0]).toEqual({ name: 'geo-chat-client', version: '2.0.0' });
    });

    it('connects, caches tools, and is idempotent', async () => {
        const c = new MCPClient('https://mcp.example/mcp');
        await c.connect();
        expect(c.isConnected).toBe(true);
        expect(c.getTools()).toEqual([{ name: 'query' }]);

        const before = clientInstances.length;
        await c.connect();
        expect(clientInstances.length).toBe(before);
    });

    it('deduplicates parallel connect calls', async () => {
        const c = new MCPClient('https://mcp.example/mcp');
        await Promise.all([c.connect(), c.connect(), c.connect()]);
        expect(clientInstances.length).toBe(1);
    });

    it('never reports connected with an empty tool cache (listTools-race)', async () => {
        // Regression for the silent MCP-tools-missing boot: connect() must not
        // flip `connected` until the tool list is cached, or a concurrent
        // connect() short-circuits and getTools() returns [] (zero remote tools,
        // no error, no fallback) for the life of the session.
        let resolveTools;
        Client.mockImplementationOnce(() => {
            const instance = buildClientInstance();
            instance.listTools = vi.fn(() => new Promise(r => { resolveTools = r; }));
            clientInstances.push(instance);
            return instance;
        });

        const c = new MCPClient('https://mcp.example/mcp');
        const connecting = c.connect();
        // Let transport.connect() resolve; we are now parked awaiting listTools.
        await Promise.resolve();
        await Promise.resolve();
        // The transport is up but the tool cache is not yet populated — the flag
        // must stay false so no concurrent caller sees an empty list as "ready".
        expect(c.isConnected).toBe(false);
        expect(c.getTools()).toEqual([]);

        resolveTools({ tools: [{ name: 'query' }, { name: 'register_hex_tiles' }] });
        await connecting;
        expect(c.isConnected).toBe(true);
        expect(c.getTools().map(t => t.name)).toEqual(['query', 'register_hex_tiles']);
    });

    it('on connect failure, marks disconnected and rethrows', async () => {
        Client.mockImplementationOnce(() => {
            const instance = buildClientInstance();
            instance.connect = vi.fn().mockRejectedValueOnce(new Error('boom'));
            clientInstances.push(instance);
            return instance;
        });
        const c = new MCPClient('https://mcp.example/mcp');
        await expect(c.connect()).rejects.toThrow('boom');
        expect(c.isConnected).toBe(false);
        expect(c.client).toBeNull();
    });
});

describe('MCPClient ensureConnected and reconnect', () => {
    it('on a live connection returns immediately — no probe round trip, no reconnect', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        const clientsBefore = clientInstances.length;
        const probesBefore = lastClient().listTools.mock.calls.length;
        await c.ensureConnected();
        // No new client (no reconnect) and no extra listTools() health-check call.
        expect(clientInstances.length).toBe(clientsBefore);
        expect(lastClient().listTools.mock.calls.length).toBe(probesBefore);
    });

    it('reconnects when the connection has been marked down', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            // Simulate callTool catching a connection error and marking the
            // transport down — ensureConnected should then rebuild it.
            c.connected = false;

            const promise = c.ensureConnected();
            await vi.advanceTimersByTimeAsync(1000);
            await promise;

            expect(clientInstances.length).toBe(2);
            expect(c.isConnected).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('throws when the reconnect budget is exhausted within the cooldown window', async () => {
        const c = new MCPClient('https://mcp/');
        c.reconnectAttempts = c.maxReconnectAttempts;
        c.lastReconnectTime = Date.now();   // recent burst → no budget reset
        await expect(c.reconnect()).rejects.toThrow(/temporarily unavailable/i);
    });

    it('a caller that keeps asking does not put the end of the cooldown off (glen-harness#54)', async () => {
        const c = new MCPClient('https://x/mcp');
        const last = Date.now() - 1000;
        c.reconnectAttempts = c.maxReconnectAttempts;
        c.lastReconnectTime = last;
        await expect(c.reconnect()).rejects.toMatchObject({ unavailable: true });
        expect(c.lastReconnectTime).toBe(last);
    });

    it('does not latch permanently — after the cooldown window a fresh reconnect is attempted', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            // Simulate a burst that exhausted the reconnect budget.
            c.reconnectAttempts = c.maxReconnectAttempts;
            c.lastReconnectTime = Date.now();

            // User pauses past the reset window, then acts again.
            vi.advanceTimersByTime(c.reconnectResetMs + 1000);

            const promise = c.reconnect();
            await vi.advanceTimersByTimeAsync(1000); // backoff for the fresh attempt
            await promise;

            // The counter was reset and a real connection was made, instead of
            // throwing the permanent "refresh the page" error forever.
            expect(c.isConnected).toBe(true);
            expect(c.reconnectAttempts).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('MCPClient callTool', () => {
    it('returns the text content of the first content part', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        const out = await c.callTool('query', { sql_query: 'SELECT 1' });
        expect(out).toBe('ok');
    });

    it('returns a placeholder string when content text is empty/whitespace', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        lastClient().callTool.mockResolvedValueOnce({ content: [{ text: '   ' }] });
        const out = await c.callTool('query', { sql_query: 'X' });
        expect(out).toMatch(/no data/i);
    });

    it('throws when result has no content', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        lastClient().callTool.mockResolvedValueOnce({ content: [] });
        await expect(c.callTool('q', {})).rejects.toThrow(/no content/i);
    });

    it('retries once on a network/fetch error and returns the retry result', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            // First call on the original client throws a connection error.
            // The retry path sets connected=false → ensureConnected → reconnect
            // → builds a fresh Client, whose callTool returns 'after-retry'.
            lastClient().callTool.mockRejectedValueOnce(new TypeError('fetch failed'));
            Client.mockImplementationOnce(() => {
                const instance = buildClientInstance();
                instance.callTool = vi.fn(async () => ({ content: [{ text: 'after-retry' }] }));
                clientInstances.push(instance);
                return instance;
            });

            const promise = c.callTool('q', {});
            await vi.advanceTimersByTimeAsync(2000);  // backoff delay
            const out = await promise;
            expect(out).toBe('after-retry');
        } finally {
            vi.useRealTimers();
        }
    });

    it('calls that fail together share one reconnect and all retry on its client (#50)', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            const first = lastClient();
            first.callTool.mockRejectedValue(new TypeError('fetch failed'));

            const calls = [c.callTool('query', { n: 1 }), c.callTool('query', { n: 2 }), c.callTool('query', { n: 3 })];
            await vi.advanceTimersByTimeAsync(2000);
            const out = await Promise.all(calls);

            expect(out).toEqual(['ok', 'ok', 'ok']);
            expect(clientInstances).toHaveLength(2);   // one reconnect, not three
            expect(first.close).toHaveBeenCalledTimes(1);
            expect(lastClient().callTool).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a call that fails after another call has reconnected retries without reconnecting (#50)', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            const first = lastClient();
            let rejectLate;
            first.callTool
                .mockRejectedValueOnce(new TypeError('fetch failed'))
                .mockImplementationOnce(() => new Promise((_, reject) => { rejectLate = reject; }));

            const early = c.callTool('query', { n: 1 });
            const late = c.callTool('query', { n: 2 });
            await vi.advanceTimersByTimeAsync(2000);
            expect(await early).toBe('ok');
            rejectLate(new TypeError('fetch failed'));
            expect(await late).toBe('ok');
            expect(clientInstances).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a call whose client another call\'s reconnect closed runs again on the new client (#50)', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            const first = lastClient();
            let closeHealthy;
            first.callTool
                .mockRejectedValueOnce(new TypeError('fetch failed'))
                .mockImplementationOnce(() => new Promise((_, reject) => { closeHealthy = reject; }));
            // Closing the old client fails the call still waiting on it, as the SDK does.
            first.close.mockImplementation(async () => {
                const err = new Error('MCP error -32000: Connection closed');
                err.name = 'McpError';
                closeHealthy(err);
            });

            const failing = c.callTool('query', { n: 1 });
            const healthy = c.callTool('query', { n: 2 });
            await vi.advanceTimersByTimeAsync(2000);
            expect(await failing).toBe('ok');
            expect(await healthy).toBe('ok');
            expect(clientInstances).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('gives metadata tools a short response timeout and the rest the long one (#20)', async () => {
        const c = new MCPClient('https://mcp/', {}, { toolTimeoutsMs: { query: 120000, fit_sdm: 0 } });
        await c.connect();
        await c.callTool('get_schema', {});
        await c.callTool('get_stac_details', {});
        await c.callTool('query', {});
        await c.callTool('fit_sdm', {});
        const timeouts = lastClient().callTool.mock.calls.map(call => call[2].timeout);
        expect(timeouts).toEqual([METADATA_TOOL_TIMEOUT_MS, METADATA_TOOL_TIMEOUT_MS, 120000, DEFAULT_TOOL_TIMEOUT_MS]);
        expect(METADATA_TOOL_TIMEOUT_MS).toBe(30000);
        expect(new MCPClient('https://mcp/').toolTimeoutMs('query')).toBe(600000);
    });

    it('reconnects and retries once when a response never comes (SDK "Request timed out") (#20)', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            const timeout = Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001 });
            lastClient().callTool.mockRejectedValueOnce(timeout);
            Client.mockImplementationOnce(() => {
                const instance = buildClientInstance();
                instance.callTool = vi.fn(async () => ({ content: [{ text: 'after-retry' }] }));
                clientInstances.push(instance);
                return instance;
            });
            const promise = c.callTool('get_schema', {});
            await vi.advanceTimersByTimeAsync(2000);
            expect(await promise).toBe('after-retry');
            expect(console.warn.mock.calls.some(([m]) => /get_schema got no response after \d+ ms/.test(m))).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('logs each call\'s start and end with the server and duration (#24)', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => {});
        try {
            const c = new MCPClient('https://mcp.example/mcp');
            await c.connect();
            await c.callTool('query', {});
            const lines = info.mock.calls.map(([m]) => m);
            expect(lines).toContain('[MCP] query → https://mcp.example/mcp (timeout 600s)');
            expect(lines.some(m => /^\[MCP\] query ← \d+ ms$/.test(m))).toBe(true);
        } finally {
            info.mockRestore();
        }
    });

    it('rethrows non-connection errors without retry', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        lastClient().callTool.mockRejectedValueOnce(new Error('SQL parse error'));
        await expect(c.callTool('q', {})).rejects.toThrow('SQL parse error');
    });
});

describe('MCPClient resources and prompts', () => {
    it('readResource returns the first content text, empty string if absent', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        expect(await c.readResource('catalog://list')).toBe('res-text');

        lastClient().readResource.mockResolvedValueOnce({ contents: [] });
        expect(await c.readResource('catalog://empty')).toBe('');
    });

    it('listResources returns the resources array', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        expect(await c.listResources()).toEqual([{ uri: 'r1' }]);
    });

    it('listPrompts returns the prompts array', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        expect(await c.listPrompts()).toEqual([{ name: 'p1' }]);
    });

    it('getPrompt joins all message texts with two newlines', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        expect(await c.getPrompt('analyst')).toBe('hi\n\nthere');
    });
});

describe('MCPClient onReconnect', () => {
    it('fires after a successful reconnect with the freshly-listed tools', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();

            const cb = vi.fn();
            c.setOnReconnect(cb);

            // A reconnect builds a fresh client that lists 2 tools.
            Client.mockImplementationOnce(() => {
                const instance = buildClientInstance();
                instance.listTools = vi.fn(async () => ({
                    tools: [{ name: 'browse_stac_catalog' }, { name: 'query' }],
                }));
                clientInstances.push(instance);
                return instance;
            });

            const promise = c.reconnect();
            await vi.advanceTimersByTimeAsync(1000);
            await promise;

            expect(cb).toHaveBeenCalledTimes(1);
            expect(cb.mock.calls[0][0].map(t => t.name)).toEqual(['browse_stac_catalog', 'query']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does NOT fire on the initial connect', async () => {
        const c = new MCPClient('https://mcp/');
        const cb = vi.fn();
        c.setOnReconnect(cb);
        await c.connect();
        expect(cb).not.toHaveBeenCalled();
    });

    it('swallows callback errors so reconnect still succeeds', async () => {
        vi.useFakeTimers();
        try {
            const c = new MCPClient('https://mcp/');
            await c.connect();
            c.setOnReconnect(() => { throw new Error('registry boom'); });

            const promise = c.reconnect();
            await vi.advanceTimersByTimeAsync(1000);
            await expect(promise).resolves.toBeUndefined();
            expect(c.isConnected).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('MCPClient disconnect and listTools refresh', () => {
    it('disconnect closes the SDK client and clears state', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        const cl = lastClient();
        await c.disconnect();
        expect(cl.close).toHaveBeenCalled();
        expect(c.isConnected).toBe(false);
        expect(c.client).toBeNull();
    });

    it('listTools() refreshes the in-memory cache', async () => {
        const c = new MCPClient('https://mcp/');
        await c.connect();
        // ensureConnected() consumes one listTools call as its health check;
        // the second is the actual refresh, so override the default impl.
        lastClient().listTools.mockResolvedValue({ tools: [{ name: 'fresh1' }, { name: 'fresh2' }] });
        const out = await c.listTools();
        expect(out.map(t => t.name)).toEqual(['fresh1', 'fresh2']);
        expect(c.getTools().map(t => t.name)).toEqual(['fresh1', 'fresh2']);
    });
});

describe('MCPClient setHeaders (glen#442)', () => {
    it('drops the connection so the next connect uses the new headers', async () => {
        const { StreamableHTTPClientTransport } = await import('../src/vendor/mcp-sdk.js');
        const c = new MCPClient('https://mcp.example/mcp', {});
        await c.connect();
        const first = lastClient();
        c.reconnectAttempts = 3;
        await c.setHeaders({ Authorization: 'Bearer new' });
        expect(first.close).toHaveBeenCalled();
        expect(c.isConnected).toBe(false);
        expect(c.reconnectAttempts).toBe(0);
        await c.connect();
        const lastTransportArgs = StreamableHTTPClientTransport.mock.calls.at(-1);
        expect(lastTransportArgs[1].requestInit.headers).toEqual({ Authorization: 'Bearer new' });
        expect(c.isConnected).toBe(true);
    });

    it('works before any connection', async () => {
        const c = new MCPClient('https://mcp.example/mcp');
        await c.setHeaders({ Authorization: 'Bearer x' });
        expect(c.headers).toEqual({ Authorization: 'Bearer x' });
    });
});
