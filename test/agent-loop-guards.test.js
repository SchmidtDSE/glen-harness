import { describe, it, expect, vi, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';

const makeAgent = (execute) => {
    const agent = new Agent(
        { llm_models: [{ value: 'm', endpoint: 'https://x/v1', api_key: 'k' }] },
        {
            getToolsForLLM: () => [],
            isLocal: () => false,
            has: () => true,
            execute: execute ?? (async () => ({ success: true, result: 'rows' })),
        },
    );
    agent.setSystemPrompt('system');
    return agent;
};

const reply = (message) => ({
    ok: true,
    json: async () => ({ choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }] }),
});
const text = (content) => reply({ content });
const call = (id, name = 'get_schema', args = { dataset_id: 'ca30x30' }) => reply({
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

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

describe('repeated successful call (glen-harness#19)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('does not run an identical repeat, then checkpoints on the next one', async () => {
        const execute = vi.fn(async () => ({ success: true, result: 'columns: a, b' }));
        const sent = mockLLM(
            call('c1'), // runs
            call('c2'), // repeat: not run, model told to use the result
            call('c3'), // repeat again: checkpoint
            text('Summary: I kept asking for the schema.'),
        );
        const agent = makeAgent(execute);

        const result = await agent.processMessage('How many acres are conserved?');

        expect(execute).toHaveBeenCalledTimes(1);
        expect(result.checkpoint).toBe(true);
        expect(sent).toHaveLength(4);
        const skipped = sent[2].messages.at(-1);
        expect(skipped).toMatchObject({ role: 'tool', tool_call_id: 'c2' });
        expect(skipped.content).toContain('already called get_schema');
    });

    it('carries on normally when the model uses the earlier result after one repeat', async () => {
        const execute = vi.fn(async () => ({ success: true, result: 'columns: a, b' }));
        mockLLM(
            call('c1'),
            call('c2'), // repeat: not run
            call('c3', 'query', { sql_query: 'SELECT 1' }), // different call: runs
            text('26,471,459 acres.'),
        );
        const agent = makeAgent(execute);

        const result = await agent.processMessage('How many acres are conserved?');

        expect(execute).toHaveBeenCalledTimes(2);
        expect(result.response).toBe('26,471,459 acres.');
    });

    it('skips a lookup repeated later in the turn, and checkpoints on an A, B, A, B cycle (#37)', async () => {
        const execute = vi.fn(async () => ({ success: true, result: 'ok' }));
        mockLLM(
            call('c1'),                                         // get_schema: runs
            call('c2', 'query', { sql_query: 'SELECT 1' }),     // runs
            call('c3'),                                         // get_schema again: skipped (1)
            call('c4', 'query', { sql_query: 'SELECT 1' }),     // query again: skipped (2) → checkpoint
            text('Summary: going in circles.'),
        );
        const agent = makeAgent(execute);

        const result = await agent.processMessage('q');

        expect(execute).toHaveBeenCalledTimes(2);
        expect(result.checkpoint).toBe(true);
    });

    it('runs a round that mixes a repeated lookup with a new call', async () => {
        const execute = vi.fn(async () => ({ success: true, result: 'ok' }));
        mockLLM(
            call('c1'),
            reply({ content: null, tool_calls: [
                { id: 'c2', type: 'function', function: { name: 'get_schema', arguments: JSON.stringify({ dataset_id: 'ca30x30' }) } },
                { id: 'c3', type: 'function', function: { name: 'query', arguments: JSON.stringify({ sql_query: 'SELECT 2' }) } },
            ] }),
            text('done'),
        );
        const agent = makeAgent(execute);
        await agent.processMessage('q');
        expect(execute).toHaveBeenCalledTimes(3);
    });

    it('always runs a tool outside the lookup list, such as a poll for a running job', async () => {
        const polls = ['{"status":"running"}', '{"status":"running"}', '{"status":"running"}', '{"status":"done","auc":0.91}'];
        const execute = vi.fn(async () => ({ success: true, result: polls.shift() }));
        const poll = (id) => call(id, 'get_sdm_result', { run_id: 'r1', wait_seconds: 60 });
        mockLLM(poll('p1'), poll('p2'), poll('p3'), poll('p4'), text('AUC 0.91.'));
        const agent = makeAgent(execute);

        const result = await agent.processMessage('fit it');

        expect(execute).toHaveBeenCalledTimes(4);
        expect(result.response).toBe('AUC 0.91.');
    });

    it('checkpoints when the same call keeps returning the same result (#37)', async () => {
        const execute = vi.fn(async () => ({ success: true, result: '{"status":"running"}' }));
        const poll = (id) => call(id, 'get_sdm_result', { run_id: 'r1', wait_seconds: 60 });
        mockLLM(...Array.from({ length: 8 }, (_, i) => poll(`p${i}`)), text('Summary: still running.'));
        const agent = makeAgent(execute);

        const result = await agent.processMessage('fit it');

        expect(execute).toHaveBeenCalledTimes(8);
        expect(result.checkpoint).toBe(true);
    });

    describe('a lookup that changes only its numbers (#38)', () => {
        const sql = (n) => `SELECT id\nFROM read_parquet('s3://b/level_03.parquet')\nWHERE a > 500000 AND a < 508970.7\nLIMIT 5 OFFSET\n${n}`;
        const page = (n) => call(`q${n}`, 'query', { sql_query: sql(n) });
        const run = async (replies, execute) => {
            const fn = vi.fn(execute);
            mockLLM(...replies);
            const result = await makeAgent(fn).processMessage('how much?');
            return { result, runs: fn.mock.calls.length };
        };
        const twelve = Array.from({ length: 12 }, (_, i) => i + 50);
        const empty = async () => ({ success: true, result: 'No results found.' });

        it('checkpoints after the same result 8 times', async () => {
            const { result, runs } = await run([...twelve.slice(0, 8).map(page), text('Summary: no more rows.')], empty);
            expect(runs).toBe(8);
            expect(result.checkpoint).toBe(true);
        });

        it('sees decimals of any length as one number, as when a threshold keeps shrinking', async () => {
            const below = (n) => call(`d${n}`, 'query', { sql_query: `SELECT id FROM t WHERE share < 0.${'0'.repeat(n)}1 LIMIT 2` });
            const { result, runs } = await run([...twelve.slice(0, 8).map(n => below(n - 48)), text('Summary.')], empty);
            expect(runs).toBe(8);
            expect(result.checkpoint).toBe(true);
        });

        it('tells the model from the 4th on, and lets it finish', async () => {
            const sent = mockLLM(...twelve.slice(0, 6).map(page), text('It is 51%.'));
            const agent = makeAgent(empty);
            const shown = [];
            agent.onToolResults = (rs) => shown.push(...rs.map(x => x.result));
            agent.onRepeatNudge = vi.fn();
            const result = await agent.processMessage('how much?');

            expect(result.response).toBe('It is 51%.');
            expect(result.checkpoint).toBeFalsy();
            const tools = sent.at(-1).messages.filter(m => m.role === 'tool').map(m => m.content);
            expect(tools.map(c => c.includes('[Note:'))).toEqual([false, false, false, true, true, true]);
            expect(tools[3]).toMatch(/^No results found\.\n\n\[Note: the last 4 calls/);
            expect(tools[5]).toContain('the last 6 calls');
            expect(shown).toEqual(Array(6).fill('No results found.'));
            expect(agent.onRepeatNudge.mock.calls).toEqual([53, 54, 55].map(n => ['query', { sql_query: sql(n) }]));
        });

        it('puts the note on one result when the 4th comes with others', async () => {
            const pair = reply({
                content: null,
                tool_calls: [53, 54].map(n => ({ id: `p${n}`, type: 'function', function: { name: 'query', arguments: JSON.stringify({ sql_query: sql(n) }) } })),
            });
            const sent = mockLLM(...twelve.slice(0, 3).map(page), pair, text('Done.'));
            await makeAgent(empty).processMessage('how much?');
            expect(sent.at(-1).messages.filter(m => m.role === 'tool' && m.content.includes('[Note:'))).toHaveLength(1);
        });

        it('says nothing while paging returns different rows', async () => {
            const sent = mockLLM(...twelve.map(page), text('Done.'));
            await makeAgent(async (_n, a) => ({ success: true, result: `rows of ${a.sql_query}` })).processMessage('list them');
            expect(JSON.stringify(sent.at(-1).messages)).not.toContain('[Note:');
        });

        it('counts them with other calls in between', async () => {
            const replies = twelve.slice(0, 8).flatMap(n => [page(n), call(`s${n}`, 'get_schema', { dataset_id: `d_${n}` })]).slice(0, -1);
            const { result, runs } = await run([...replies, text('Summary.')], async (name) => (name === 'query' ? empty() : { success: true, result: 'columns' }));
            expect(runs).toBe(15);
            expect(result.checkpoint).toBe(true);
        });

        it('leaves paging alone, which returns different rows', async () => {
            const { result, runs } = await run([...twelve.map(page), text('Done.')], async (_n, a) => ({ success: true, result: `rows of ${a.sql_query}` }));
            expect(runs).toBe(12);
            expect(result.checkpoint).toBeFalsy();
        });

        it('leaves alone the same empty result from different tables or words', async () => {
            const other = twelve.map(n => call(`t${n}`, 'query', { sql_query: `SELECT 1 FROM level_${n}` }));
            const { result, runs } = await run([...other, text('Not there.')], empty);
            expect(runs).toBe(12);
            expect(result.checkpoint).toBeFalsy();
        });

        it('does not count failed calls, as when pinging a server that is down', async () => {
            const { result, runs } = await run([...twelve.map(page), text('The server is down.')], async () => ({ success: false, result: 'Error executing query: unavailable' }));
            expect(runs).toBe(12);
            expect(result.checkpoint).toBeFalsy();
        });

        it('does not count writing a table in numbered chunks', async () => {
            const chunk = (n) => call(`w${n}`, 'query', { sql_query: `-- one chunk\nCOPY (SELECT * FROM t WHERE chunk = ${n}) TO 's3://out/union-${n}.parquet'` });
            const { result, runs } = await run([...twelve.map(chunk), text('Written.')], async () => ({ success: true, result: 'Command executed successfully.' }));
            expect(runs).toBe(12);
            expect(result.checkpoint).toBeFalsy();
        });

        it('counts calls sent together once', async () => {
            const together = reply({
                content: null,
                tool_calls: twelve.map(n => ({ id: `p${n}`, type: 'function', function: { name: 'query', arguments: JSON.stringify({ sql_query: sql(n) }) } })),
            });
            const { result, runs } = await run([together, text('None of them.')], empty);
            expect(runs).toBe(12);
            expect(result.checkpoint).toBeFalsy();
        });

        it('leaves a tool outside the lookup list alone, whose numbers do something', async () => {
            const fly = twelve.map(n => call(`f${n}`, 'fly_to', { zoom: n }));
            const { result, runs } = await run([...fly, text('Flown.')], async () => ({ success: true, result: '{"success":true}' }));
            expect(runs).toBe(12);
            expect(result.checkpoint).toBeFalsy();
        });
    });

    it('takes the list of lookup tools from repeat_skip_tools', async () => {
        const execute = vi.fn(async () => ({ success: true, result: 'ok' }));
        mockLLM(call('c1'), call('c2'), text('done'));
        const agent = new Agent(
            { llm_models: [{ value: 'm', endpoint: 'https://x/v1' }], repeat_skip_tools: [] },
            { getToolsForLLM: () => [], isLocal: () => false, has: () => true, execute },
        );
        await agent.processMessage('q');
        expect(execute).toHaveBeenCalledTimes(2);
    });
});

describe('empty reply (glen-harness#25)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('asks once more after an empty reply, without sending the empty reply back', async () => {
        const sent = mockLLM(call('c1'), text(''), text('The answer is 42.'));
        const agent = makeAgent();

        const result = await agent.processMessage('q');

        expect(result.response).toBe('The answer is 42.');
        const retry = sent[2].messages;
        expect(retry.at(-1).role).toBe('user');
        expect(retry.at(-1).content).toContain('Your last reply was empty');
        expect(retry.some(m => m.role === 'assistant' && m.content === '')).toBe(false);
        // The retry prompt is not kept in history.
        expect(agent.messages.some(m => /last reply was empty/.test(m.content))).toBe(false);
        expect(agent.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    });

    it('falls back after a second empty reply', async () => {
        mockLLM(text(''), text(''));
        const agent = makeAgent();

        const result = await agent.processMessage('q');

        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(result.response).toMatch(/trouble generating a response/);
    });
});

describe('no model configured (glen#542)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('refuses with a clear error instead of sending a request to a made-up endpoint', async () => {
        global.fetch = vi.fn();
        const agent = new Agent({}, { getToolsForLLM: () => [] });
        expect(agent.getModelConfig()).toBeNull();
        await expect(agent.processMessage('q')).rejects.toThrow(/model service could not be reached/);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(agent.messages).toEqual([]);
    });
});

describe('final answer that announces a check it never ran (glen-harness#26)', () => {
    afterEach(() => vi.restoreAllMocks());
    const agent = () => makeAgent();

    it('finds announcements', () => {
        const a = agent();
        expect(a.announcedCheck('I have the answer. Let me also verify there\'s nothing closer in a neighboring h0 partition.'))
            .toBe('Let me also verify there\'s nothing closer in a neighboring h0 partition.');
        expect(a.announcedCheck('The total is 26.5M acres.\n\nI\'ll now run a query for the GAP 2 share.')).toMatch(/^I'll now run/);
        expect(a.announcedCheck('Next, I\'ll check the 2023 data.')).toBe('Next, I\'ll check the 2023 data.');
        expect(a.announcedCheck('Let me double-check the denominator.')).toBe('Let me double-check the denominator.');
    });

    it('leaves offers, questions, in-place arithmetic, past tense and code alone', () => {
        const a = agent();
        for (const text of [
            'Want me to check the neighboring partitions?',
            'Should I run the same query for 2023?',
            'If you\'d like, I\'ll run the same query for 2023.',
            'I can verify this against the GFW totals.',
            'Let me know if you want a breakdown by county.',
            'Say the word and I\'ll run that.',
            'Blue oak or coast live oak woodland — say which and I\'ll run it.',
            'If you meant the Namibian site instead, let me know and I\'ll re-frame.',
            'The map is running headless in this session, so I\'ll report the numbers directly.',
            'Let me calculate: 26.5 / 101.5 = 26.1%.',
            'Let me put the two figures together: 17.7M + 8.7M = 26.5M.',
            'I checked the schema and ran one query.',
            'The answer is 26.5 million acres.\n\n```sql\n-- let me check\nSELECT 1\n```',
            '> Let me verify this, the user wrote.',
            '',
        ]) expect(a.announcedCheck(text), text).toBeNull();
    });

    it('finds a closing announcement whatever its verb (glen-harness#63)', () => {
        const a = agent();
        for (const text of [
            'The recursive CTE drops the attribute columns. Let me carry them through.',
            'Let me inspect what PAD-US records actually cover these cells.',
            'The join failed.\n\nNow let me rewrite it with a CTE.',
            'Let me summarize the results:',
        ]) expect(a.announcedCheck(text), text).not.toBeNull();
        for (const text of [
            'Let me carry them through. The total is 26.5M acres.',
            'Let me lay out the SQL:\n\n```sql\nSELECT 1\n```',
            'Which GAP codes count as conserved?\n\nI\'ll compute the share for whichever you choose.',
            'The map has no labels, so I\'ll give the numbers here.',
            'Let me know which one you meant.',
        ]) expect(a.announcedCheck(text), text).toBeNull();
    });

    it('asks once, then runs the check the model announced', async () => {
        const execute = vi.fn(async () => ({ success: true, result: 'nearest: 156.3 km' }));
        const sent = mockLLM(
            call('c1', 'query', { sql_query: 'SELECT 1' }),
            text('I have the answer: 260 km. Let me also verify there is nothing closer in a neighboring partition.'),
            call('c2', 'query', { sql_query: 'SELECT 2' }),
            text('The nearest fishing was 156.3 km away.'),
        );
        const a = makeAgent(execute);

        const result = await a.processMessage('How close did fishing come to Jarvis Island?');

        expect(result.response).toBe('The nearest fishing was 156.3 km away.');
        expect(execute).toHaveBeenCalledTimes(2);
        const prompt = sent[2].messages.at(-1);
        expect(prompt.role).toBe('user');
        expect(prompt.content).toContain('Let me also verify there is nothing closer');
        // Neither the announcing reply nor the prompt stays in history.
        expect(a.messages.some(m => /260 km|called no tool/.test(m.content ?? ''))).toBe(false);
        expect(a.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    });

    it('accepts the second reply as final, even if it announces again', async () => {
        mockLLM(
            text('Let me verify that first.'),
            text('Let me verify that again.'),
        );
        const a = makeAgent();
        const result = await a.processMessage('q');
        expect(global.fetch).toHaveBeenCalledTimes(2);
        expect(result.response).toBe('Let me verify that again.');
    });
});

describe('tool-result cap (glen-harness#42)', () => {
    afterEach(() => vi.restoreAllMocks());

    const resultSent = async (name) => {
        const big = 'x'.repeat(30000);
        const sent = mockLLM(call('c1', name, { dataset_id: 'gye-parcels' }), text('done'));
        await makeAgent(async () => ({ success: true, result: big })).processMessage('q');
        return sent[1].messages.at(-1).content;
    };

    it('passes a 30,000-character schema whole', async () => {
        expect(await resultSent('get_schema')).toHaveLength(30000);
    });

    it('still cuts a 30,000-character query result at 16,000', async () => {
        const content = await resultSent('query');
        expect(content.startsWith('x'.repeat(16000))).toBe(true);
        expect(content).toMatch(/\.\.\. \(truncated\)$/);
        expect(content.length).toBeLessThan(16100);
    });
});
