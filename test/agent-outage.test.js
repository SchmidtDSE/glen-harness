import { describe, it, expect, vi, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';
import { ToolRegistry } from '../src/tool-registry.js';
import { errorKind, failureKind } from '../src/tool-failure.js';

const reply = (message) => ({ ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }] }) });
const text = (content) => reply({ content });
let n = 0;
const call = (sql = 'SELECT 1') => reply({ content: null, tool_calls: [{ id: `c${n++}`, type: 'function', function: { name: 'query', arguments: JSON.stringify({ sql }) } }] });

/** An agent on a real registry whose one server answers with these, in turn (an Error is thrown). */
function setup(answers, replies, config = {}) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const callTool = vi.fn(async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; });
    const registry = new ToolRegistry();
    registry.registerRemote([{ name: 'query', description: 'q', inputSchema: { type: 'object', properties: { sql: { type: 'string' } } } }], { callTool });
    const agent = new Agent({ llm_models: [{ value: 'm', endpoint: 'https://x/v1', api_key: 'k' }], outage_wait_ms: 1, ...config }, registry);
    agent.setSystemPrompt('s');
    agent.onOutage = vi.fn();
    const sent = [];
    global.fetch = vi.fn(async (_u, o) => { sent.push(JSON.parse(o.body).messages); return replies.shift(); });
    return { agent, sent, callTool };
}
const down = () => Object.assign(new Error('MCP server temporarily unavailable. Please try again in a moment.'), { unavailable: true });
const S3 = "SQL Error: IO Error: Timeout was reached error for HTTP GET to 'https://s3/x.parquet'";
afterEach(() => vi.restoreAllMocks());

describe('the kind of a failure (glen-harness#54)', () => {
    it.each([
        [down(), 'transient'],
        [new Error('Error POSTing to endpoint (HTTP 401): Unauthorized'), 'auth'],
        [new Error('Error POSTing to endpoint (HTTP 503): no healthy upstream'), 'transient'],
        [Object.assign(new Error('Request timed out'), { code: -32001 }), 'transient'],
        [new TypeError('Failed to fetch'), 'transient'],
        [Object.assign(new Error('Invalid arguments for tool query'), { code: -32602 }), 'call'],
    ])('%s', (err, kind) => expect(errorKind(err)).toBe(kind));

    it.each([
        [S3, 'transient'],
        ['SQL Error: HTTP Error: Unable to connect to URL "https://s3/x": 503 (HTTP 503 Service Unavailable)', 'transient'],
        ['SQL Error: HTTP Error: HTTP GET error on "https://s3/x" (HTTP 404)', 'call'],
        ['SQL Error: Parser Error: syntax error at or near "timed out"', 'call'],
        ['SQL Error: Binder Error: Referenced column "HTTP 503" not found', 'call'],
    ])('%s', (result, kind) => expect(failureKind({ success: true, result })).toBe(kind));

    it('an error before the call goes out is the call\'s', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const reg = new ToolRegistry();
        reg.registerRemote([{ name: 'query', inputSchema: {} }], { callTool: vi.fn() }, () => { throw new Error('Unbound token, connection closed'); });
        expect(await reg.execute('query', {})).toMatchObject({ success: false, failure: 'call' });
    });
});

describe('a turn when the server fails', () => {
    it('waits, has the same call sent again, and goes on when it works', async () => {
        const { agent, sent } = setup([down(), '| n |\n|---|\n| 5 |'], [call(), call(), text('Five.')]);
        expect((await agent.processMessage('q')).response).toBe('Five.');
        expect(agent.onOutage).toHaveBeenCalledWith(1);
        expect(sent[1].at(-1).content).toMatch(/not your call. Send the same call once more, unchanged/);
        expect(JSON.stringify(sent)).not.toMatch(/will not help/);
    });

    it('stops at a checkpoint on the second failure, even of another call, and can be continued', async () => {
        const { agent, sent, callTool } = setup([down(), S3, 'rows'], [call(), call('SELECT 2'), text('The data server is not answering.'), call(), text('Done.')]);
        expect(await agent.processMessage('q')).toMatchObject({ checkpoint: true, response: 'The data server is not answering.' });
        expect(sent[2].at(-1).content).toMatch(/data server failed again/);
        expect(callTool).toHaveBeenCalledTimes(2);
        expect((await agent.processMessage('continue')).response).toBe('Done.');
    });

    it('does not ask for a slow call again unchanged, but for the same quantity (SchmidtDSE/glen#419)', async () => {
        const { agent, sent } = setup([S3, S3], [call(), call('SELECT 2'), text('It did not finish.')]);
        const run = agent.toolRegistry.execute.bind(agent.toolRegistry);
        agent.toolRegistry.execute = async (...a) => ({ ...(await run(...a)), ms: 600000 });
        expect(await agent.processMessage('q')).toMatchObject({ checkpoint: true });
        expect(agent.onOutage).not.toHaveBeenCalled();
        expect(sent[1].at(-1).content).toMatch(/must still compute the same quantity/);
        expect(sent[1].at(-1).content).not.toMatch(/unchanged/);
        expect(sent[2].at(-1).content).toMatch(/did not finish/);
    });

    it('does not wait after a call that was itself slow, and Stop ends the wait', async () => {
        const slow = setup([down(), 'rows'], [call(), call(), text('ok')], { outage_wait_ms: 0 });
        await slow.agent.processMessage('q');
        expect(slow.agent.onOutage).not.toHaveBeenCalled();
        const { agent, callTool } = setup([down()], [call()], { outage_wait_ms: 60000 });
        agent.onOutage = () => setTimeout(() => agent.abort(), 5);
        expect(await agent.processMessage('q')).toMatchObject({ cancelled: true });
        expect(callTool).toHaveBeenCalledTimes(1);
    });

    it('ends at once when the server refuses access, with no second model call', async () => {
        const { agent, sent } = setup([new Error('Error POSTing to endpoint (HTTP 401): Unauthorized')], [call()]);
        const res = await agent.processMessage('q');
        expect(res).toMatchObject({ accessRefused: true, cancelled: false });
        expect(res.response).toMatch(/refused access/);
        expect(sent).toHaveLength(1);
        expect(agent.messages.at(-1)).toMatchObject({ role: 'assistant', content: res.response });
    });

    it('still tells a model that repeats bad SQL that it will not help, then stops', async () => {
        const bad = 'SQL Error: Parser Error: syntax error';
        const { agent, sent } = setup([bad, bad, bad], [call('X'), call('X'), call('X'), text('Stuck.')]);
        expect(await agent.processMessage('q')).toMatchObject({ checkpoint: true });
        expect(sent[2].at(-1).content).toMatch(/identical call will not help/);
        expect(agent.onOutage).not.toHaveBeenCalled();
    });
});
