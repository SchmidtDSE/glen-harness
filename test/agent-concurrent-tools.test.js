import { describe, it, expect, vi, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import { ToolRegistry, CONCURRENT_TOOLS } from '../src/tool-registry.js';

// glen-harness#50: a turn's adjacent remote read-only calls run at the same
// time; local tools and remote tools that may write keep the model's order.

const reply = (message) => ({
    ok: true,
    json: async () => ({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }] }),
});
const text = (content) => reply({ content });
const tc = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const calls = (...toolCalls) => reply({ content: null, tool_calls: toolCalls });

function mockLLM(...replies) {
    const sent = [];
    global.fetch = vi.fn(async (_url, opts) => {
        sent.push(JSON.parse(opts.body));
        const next = replies.shift();
        if (!next) throw new Error('no reply queued');
        return next;
    });
    return sent;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A real registry with remote tools on a fake MCP client whose calls log when
 * they start and end, and local tools that do the same.
 */
function setup({ delays = {}, fail = {}, annotations = {}, config = {} } = {}) {
    const log = [];
    let running = 0;
    let maxRunning = 0;
    const mcpClient = {
        async callTool(name, args) {
            const key = args.sql_query ?? args.sql ?? name;
            log.push(`start ${key}`);
            running++;
            maxRunning = Math.max(maxRunning, running);
            await sleep(delays[key] ?? 20);
            running--;
            log.push(`end ${key}`);
            if (fail[key]) throw new Error(fail[key]);
            return `result of ${key}`;
        },
    };
    const registry = new ToolRegistry();
    registry.registerRemote(
        ['query', 'get_schema', 'register_hex_tiles', 'custom_read'].map((name) => ({
            name,
            description: name,
            inputSchema: { type: 'object', properties: {} },
            ...(annotations[name] ? { annotations: annotations[name] } : {}),
        })),
        mcpClient,
    );
    registry.registerLocal({
        name: 'show_layer',
        description: 'show a layer',
        inputSchema: { type: 'object', properties: {} },
        execute: async ({ layer }) => {
            log.push(`local ${layer}`);
            return `shown ${layer}`;
        },
    });
    const agent = new Agent({ llm_models: [{ value: 'm', endpoint: 'https://x/v1', api_key: 'k' }], ...config }, registry);
    agent.setSystemPrompt('system');
    return { agent, registry, log, maxRunning: () => maxRunning };
}

describe('concurrent remote calls (glen-harness#50)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('runs remote read-only calls at the same time, in about the time of the slowest', async () => {
        const { agent, maxRunning } = setup({ delays: { a: 200, b: 200, c: 200 } });
        mockLLM(
            calls(
                tc('c1', 'query', { sql_query: 'a' }),
                tc('c2', 'query', { sql_query: 'b' }),
                tc('c3', 'query', { sql_query: 'c' }),
            ),
            text('done'),
        );
        const t0 = Date.now();
        const result = await agent.processMessage('q');
        const elapsed = Date.now() - t0;

        expect(result.response).toBe('done');
        expect(maxRunning()).toBe(3);
        expect(elapsed).toBeLessThan(450); // in order: 600 ms
        expect(result.sqlQueries).toEqual(['a', 'b', 'c']);
    });

    it('sends tool messages in call order when calls finish out of order', async () => {
        const { agent } = setup({ delays: { slow: 120, fast: 5 } });
        const sent = mockLLM(
            calls(tc('c1', 'query', { sql_query: 'slow' }), tc('c2', 'query', { sql_query: 'fast' })),
            text('done'),
        );
        await agent.processMessage('q');

        const toolMsgs = sent[1].messages.filter((m) => m.role === 'tool');
        expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(['c1', 'c2']);
        expect(toolMsgs.map((m) => m.content)).toEqual(['result of slow', 'result of fast']);
    });

    it('keeps the model\'s order around local and writing calls, running only adjacent reads together', async () => {
        const { agent, log } = setup({ delays: { a: 30, b: 30, c: 30, hex: 10 } });
        const sent = mockLLM(
            calls(
                tc('c1', 'query', { sql_query: 'a' }),
                tc('c2', 'query', { sql_query: 'b' }),
                tc('c3', 'show_layer', { layer: 'one' }),
                tc('c4', 'register_hex_tiles', { sql: 'hex' }),
                tc('c5', 'query', { sql_query: 'c' }),
            ),
            text('done'),
        );
        await agent.processMessage('q');

        expect(log.slice(0, 2)).toEqual(['start a', 'start b']);
        expect(log.slice(2, 4).sort()).toEqual(['end a', 'end b']);
        expect(log.slice(4)).toEqual(['local one', 'start hex', 'end hex', 'start c', 'end c']);
        const toolMsgs = sent[1].messages.filter((m) => m.role === 'tool');
        expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    });

    it('a read the model put after a write runs after it', async () => {
        const { agent, log } = setup();
        mockLLM(
            calls(tc('c1', 'register_hex_tiles', { sql: 'hex' }), tc('c2', 'query', { sql_query: 'a' })),
            text('done'),
        );
        await agent.processMessage('q');
        expect(log).toEqual(['start hex', 'end hex', 'start a', 'end a']);
    });

    it('runs at most four calls at once by default, and max_concurrent_tools changes it', async () => {
        const many = Array.from({ length: 10 }, (_, k) => tc(`c${k}`, 'query', { sql_query: `q${k}` }));
        const four = setup();
        mockLLM(calls(...many), text('done'));
        const result = await four.agent.processMessage('q');
        expect(four.maxRunning()).toBe(4);
        expect(result.sqlQueries).toEqual(many.map((_, k) => `q${k}`));

        const two = setup({ config: { max_concurrent_tools: 2 } });
        mockLLM(calls(...many), text('done'));
        await two.agent.processMessage('q');
        expect(two.maxRunning()).toBe(2);
    });

    it('keeps the other results when one concurrent call fails', async () => {
        const { agent } = setup({ fail: { bad: 'boom' } });
        const sent = mockLLM(
            calls(tc('c1', 'query', { sql_query: 'bad' }), tc('c2', 'query', { sql_query: 'good' })),
            text('done'),
        );
        await agent.processMessage('q');

        const toolMsgs = sent[1].messages.filter((m) => m.role === 'tool');
        expect(toolMsgs[0].content).toContain('boom');
        expect(toolMsgs[1].content).toBe('result of good');
    });

    it('starts none of the queued calls after Stop', async () => {
        const { agent, log } = setup({ delays: Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`q${k}`, 100])) });
        mockLLM(calls(...Array.from({ length: 8 }, (_, k) => tc(`c${k}`, 'query', { sql_query: `q${k}` }))));
        const pending = agent.processMessage('q');
        await sleep(30);
        agent.abort();
        expect((await pending).cancelled).toBe(true);
        await sleep(250);
        expect(log.filter((l) => l.startsWith('start'))).toHaveLength(4);
    });

    it('cancels the whole turn on abort', async () => {
        const { agent } = setup({ delays: { a: 500, b: 500 } });
        mockLLM(calls(tc('c1', 'query', { sql_query: 'a' }), tc('c2', 'query', { sql_query: 'b' })));
        const pending = agent.processMessage('q');
        await sleep(50);
        agent.abort();
        const result = await pending;
        expect(result.cancelled).toBe(true);
    });
});

describe('ToolRegistry.runsConcurrently', () => {
    it('is true for listed remote tools and tools their server marks read-only', () => {
        const { registry } = setup({ annotations: { custom_read: { readOnlyHint: true } } });
        expect(registry.runsConcurrently('query')).toBe(true);
        expect(registry.runsConcurrently('get_schema')).toBe(true);
        expect(registry.runsConcurrently('custom_read')).toBe(true);
        expect(registry.runsConcurrently('register_hex_tiles')).toBe(false);
        expect(registry.runsConcurrently('show_layer')).toBe(false);
        expect(registry.runsConcurrently('missing')).toBe(false);
        expect(CONCURRENT_TOOLS).not.toContain('register_hex_tiles');
    });

    it('believes a server that marks a listed tool as writing', () => {
        const registry = new ToolRegistry();
        registry.registerRemote([
            { name: 'query', annotations: { readOnlyHint: false } },
            { name: 'decide', annotations: { destructiveHint: true } },
            { name: 'read_rows', annotations: { readOnlyHint: true } },
        ], {});
        expect(registry.runsConcurrently('query')).toBe(false);
        expect(registry.runsConcurrently('decide')).toBe(false);
        expect(registry.runsConcurrently('read_rows')).toBe(true);
    });

    it('takes an override list, which also overrules a server\'s readOnlyHint', () => {
        const registry = new ToolRegistry({ concurrentTools: [] });
        registry.registerRemote([{ name: 'query' }, { name: 'hinted', annotations: { readOnlyHint: true } }], {});
        expect(registry.runsConcurrently('query')).toBe(false);
        expect(registry.runsConcurrently('hinted')).toBe(false);
    });
});
