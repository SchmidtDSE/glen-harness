import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from '../src/agent.js';

const stubToolRegistry = {
    getToolsForLLM: () => [],
    isLocal: () => true,
    execute: async () => ({ result: '' }),
    has: () => false,
};

const makeAgent = () => {
    const agent = new Agent(
        { llm_models: [{ value: 'm', endpoint: 'https://x/v1', api_key: 'k' }] },
        stubToolRegistry,
    );
    return agent;
};

const okResponse = (message) => ({
    ok: true,
    json: async () => ({ choices: [{ message }] }),
});

describe('Agent reasoning extraction', () => {
    let originalFetch;

    beforeEach(() => {
        originalFetch = global.fetch;
    });

    afterEach(() => {
        global.fetch = originalFetch;
        vi.restoreAllMocks();
    });

    it('emits onReasoning when reasoning_content is present on the message', async () => {
        const agent = makeAgent();
        const events = [];
        agent.onReasoning = (text, iter) => events.push({ text, iter });

        global.fetch = vi.fn().mockResolvedValueOnce(okResponse({
            role: 'assistant',
            content: 'Here you go.',
            reasoning_content: 'I considered options A and B and chose B.',
        }));

        await agent.processMessage('hi');

        expect(events).toHaveLength(1);
        expect(events[0].text).toBe('I considered options A and B and chose B.');
    });

    it('emits onReasoning for inline <think> blocks and strips them from displayed content', async () => {
        const agent = makeAgent();
        const events = [];
        agent.onReasoning = (text) => events.push(text);

        global.fetch = vi.fn().mockResolvedValueOnce(okResponse({
            role: 'assistant',
            content: '<think>step 1\nstep 2</think>\nFinal answer here.',
        }));

        const { response } = await agent.processMessage('hi');

        expect(events).toHaveLength(1);
        expect(events[0]).toContain('step 1');
        expect(events[0]).toContain('step 2');
        // The displayed response should not contain the <think> block
        expect(response).not.toContain('<think>');
        expect(response).toContain('Final answer here.');
    });

    it('handles multiple <think> blocks in one message', async () => {
        const agent = makeAgent();
        const events = [];
        agent.onReasoning = (text) => events.push(text);

        global.fetch = vi.fn().mockResolvedValueOnce(okResponse({
            role: 'assistant',
            content: '<think>first</think>middle<think>second</think>end',
        }));

        const { response } = await agent.processMessage('hi');

        // Both think blocks captured (joined)
        expect(events).toHaveLength(1);
        expect(events[0]).toContain('first');
        expect(events[0]).toContain('second');
        // Visible content has both blocks stripped
        expect(response).not.toContain('<think>');
        expect(response).toContain('middle');
        expect(response).toContain('end');
    });

    it('does not emit onReasoning when neither reasoning_content nor <think> is present', async () => {
        const agent = makeAgent();
        const events = [];
        agent.onReasoning = (text) => events.push(text);

        global.fetch = vi.fn().mockResolvedValueOnce(okResponse({
            role: 'assistant',
            content: 'Plain answer.',
        }));

        await agent.processMessage('hi');

        expect(events).toHaveLength(0);
    });

    it('strips reasoning_content from the assistant message stored in history', async () => {
        const agent = makeAgent();
        agent.onReasoning = () => {};

        global.fetch = vi.fn().mockResolvedValueOnce(okResponse({
            role: 'assistant',
            content: 'Answer.',
            reasoning_content: 'Big chain of thought that should not be re-sent.',
        }));

        await agent.processMessage('hi');

        const lastAssistant = agent.messages.at(-1);
        expect(lastAssistant.role).toBe('assistant');
        expect(lastAssistant.reasoning_content).toBeUndefined();
        expect(lastAssistant.content).toBe('Answer.');
    });

    it('reads and strips a `reasoning` field, as NRP and OpenRouter name it (glen-harness#61)', () => {
        const agent = makeAgent();
        const message = { role: 'assistant', content: 'Answer.', reasoning: 'Weighed A and B.' };
        expect(agent.extractReasoning(message)).toBe('Weighed A and B.');
        expect(message).toEqual({ role: 'assistant', content: 'Answer.' });
        // Both names for one trace: shown once.
        expect(agent.extractReasoning({ content: '', reasoning: 'Same.', reasoning_content: 'Same.' })).toBe('Same.');
        expect(agent.extractReasoning({ content: 'Hi', reasoning: null })).toBeNull();
    });
});

// Build an agent whose config carries the given per-model + top-level keys.
const makeConfiguredAgent = (modelExtra = {}, topLevel = {}) => new Agent(
    {
        llm_models: [{ value: 'm', endpoint: 'https://x/v1', api_key: 'k', ...modelExtra }],
        ...topLevel,
    },
    stubToolRegistry,
);

describe('Agent reasoning-toggle resolution (#283)', () => {
    it('_reasoningCapable is false by default (opt-in)', () => {
        const a = makeConfiguredAgent();
        expect(a._reasoningCapable(a.getModelConfig())).toBe(false);
    });

    it('_reasoningCapable reads per-model, then top-level, per-model wins', () => {
        const perModel = makeConfiguredAgent({ reasoning_toggle: true });
        expect(perModel._reasoningCapable(perModel.getModelConfig())).toBe(true);

        const global = makeConfiguredAgent({}, { reasoning_toggle: true });
        expect(global._reasoningCapable(global.getModelConfig())).toBe(true);

        const perModelOff = makeConfiguredAgent({ reasoning_toggle: false }, { reasoning_toggle: true });
        expect(perModelOff._reasoningCapable(perModelOff.getModelConfig())).toBe(false);
    });

    it('_reasoningDefault returns a boolean when set, else undefined', () => {
        const none = makeConfiguredAgent();
        expect(none._reasoningDefault(none.getModelConfig())).toBeUndefined();

        const off = makeConfiguredAgent({ reasoning_default: false });
        expect(off._reasoningDefault(off.getModelConfig())).toBe(false);

        const globalOn = makeConfiguredAgent({}, { reasoning_default: true });
        expect(globalOn._reasoningDefault(globalOn.getModelConfig())).toBe(true);
    });

    it('_thinkingParams emits nothing when the model does not participate', () => {
        const a = makeConfiguredAgent();
        expect(a._thinkingParams(a.getModelConfig())).toEqual({});
    });

    it('_thinkingParams emits a configured default even without a toggle', () => {
        const a = makeConfiguredAgent({ reasoning_default: false });
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ enable_thinking: false });
    });

    it('_thinkingParams: toggle-capable, no default, no override → on (matches UI)', () => {
        // The toggle renders as "on" in this state (chat-ui reasoningState()),
        // so we must actually send enable_thinking:true — not omit and defer to
        // the backend default, which could disagree with what the user sees.
        const a = makeConfiguredAgent({ reasoning_toggle: true });
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ enable_thinking: true });
    });

    it('_thinkingParams: user override wins over the configured default', () => {
        const a = makeConfiguredAgent({ reasoning_toggle: true, reasoning_default: true });
        a.reasoningOverride = false;
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ enable_thinking: false });
    });

    it('setModel clears the reasoning override', () => {
        const a = makeConfiguredAgent({ reasoning_toggle: true });
        a.reasoningOverride = false;
        a.setModel('m');
        expect(a.reasoningOverride).toBeNull();
    });
});

describe('Agent.callLLM enable_thinking in payload (#283)', () => {
    let originalFetch;
    beforeEach(() => { originalFetch = global.fetch; });
    afterEach(() => { global.fetch = originalFetch; vi.restoreAllMocks(); });

    const captureBodies = () => {
        const bodies = [];
        global.fetch = vi.fn(async (url, opts) => {
            bodies.push(JSON.parse(opts.body));
            return okResponse({ role: 'assistant', content: 'ok' });
        });
        return bodies;
    };

    it('omits enable_thinking for a non-participating model', async () => {
        const a = makeConfiguredAgent();
        const bodies = captureBodies();
        await a.callLLM('https://x/v1', a.getModelConfig(), [], []);
        expect('enable_thinking' in bodies[0]).toBe(false);
    });

    it('sends enable_thinking:false when the user turns reasoning off', async () => {
        const a = makeConfiguredAgent({ reasoning_toggle: true, reasoning_default: true });
        a.reasoningOverride = false;
        const bodies = captureBodies();
        await a.callLLM('https://x/v1', a.getModelConfig(), [], []);
        expect(bodies[0].enable_thinking).toBe(false);
    });
});

describe('Agent reasoning level (#23)', () => {
    const agentWith = (model) => new Agent(
        { llm_models: [{ value: 'm', endpoint: 'https://x/v1', ...model }] },
        stubToolRegistry,
    );

    it('sends nothing for a model with no levels or toggle', () => {
        const a = agentWith({});
        expect(a.reasoningLevels()).toEqual([]);
        expect(a._thinkingParams(a.getModelConfig())).toEqual({});
    });

    it('sends nothing until the user picks a level, so the proxy applies its default', () => {
        const a = agentWith({ reasoning_levels: ['none', 'low', 'medium', 'high'], reasoning_level: 'medium' });
        expect(a.reasoningLevel()).toBe('medium');
        expect(a._thinkingParams(a.getModelConfig())).toEqual({});
        a.reasoningLevelOverride = 'low';
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ reasoning_level: 'low' });
        expect(a.reasoningLevel()).toBe('low');
    });

    it('ignores a pick the model does not list', () => {
        const a = agentWith({ reasoning_levels: ['low', 'high'], reasoning_level: 'high' });
        a.reasoningLevelOverride = 'medium';
        expect(a._thinkingParams(a.getModelConfig())).toEqual({});
        expect(a.reasoningLevel()).toBe('high');
    });

    it('accepts max as a level and as the default (#44)', () => {
        const a = agentWith({ reasoning_levels: ['low', 'high', 'max'], reasoning_level: 'max' });
        expect(a.reasoningLevels()).toEqual(['low', 'high', 'max']);
        expect(a.reasoningLevel()).toBe('max');
        expect(a._thinkingParams(a.getModelConfig())).toEqual({});
        a.reasoningLevelOverride = 'high';
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ reasoning_level: 'high' });
        a.reasoningLevelOverride = 'max';
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ reasoning_level: 'max' });
    });

    it('never sends enable_thinking for a model with levels, even with the old toggle settings', () => {
        const a = agentWith({ reasoning_toggle: true, reasoning_default: true, reasoning_levels: ['none', 'high'] });
        expect(a._thinkingParams(a.getModelConfig())).toEqual({});
        a.reasoningLevelOverride = 'none';
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ reasoning_level: 'none' });
        a.reasoningOverride = false;
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ reasoning_level: 'none' });
    });

    it('keeps the on/off toggle for a model without levels', () => {
        const a = agentWith({ reasoning_toggle: true });
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ enable_thinking: true });
        a.reasoningLevelOverride = 'low';
        expect(a._thinkingParams(a.getModelConfig())).toEqual({ enable_thinking: true });
    });

    it('puts reasoning_level in the request and resets the pick on a model switch', async () => {
        const a = new Agent({ llm_models: [
            { value: 'm', endpoint: 'https://x/v1', reasoning_levels: ['low', 'high'] },
            { value: 'n', endpoint: 'https://x/v1' },
        ] }, stubToolRegistry);
        a.reasoningLevelOverride = 'low';
        const bodies = [];
        global.fetch = vi.fn(async (_u, opts) => { bodies.push(JSON.parse(opts.body)); return okResponse({ role: 'assistant', content: 'ok' }); });
        await a.processMessage('q');
        expect(bodies[0].reasoning_level).toBe('low');
        expect('reasoning_effort' in bodies[0]).toBe(false);
        expect('enable_thinking' in bodies[0]).toBe(false);
        a.setModel('n');
        expect(a.reasoningLevelOverride).toBeNull();
        await a.processMessage('q2');
        expect('reasoning_level' in bodies[1]).toBe(false);
    });
});

describe('replaying reasoning within a turn (glen-harness#76)', () => {
    let originalFetch;
    beforeEach(() => { originalFetch = global.fetch; });
    afterEach(() => { global.fetch = originalFetch; vi.restoreAllMocks(); });

    /** Two tool rounds and an answer, then a second question; returns each request's messages. */
    async function run(field, settings) {
        const registry = { ...stubToolRegistry, getToolsForLLM: () => [{ type: 'function', function: { name: 'look' } }], execute: async () => ({ success: true, result: 'ok' }) };
        const agent = new Agent({ llm_models: [{ value: 'm', endpoint: 'https://x/v1', api_key: 'k', ...settings }] }, registry);
        const call = (n) => ({ role: 'assistant', content: null, [field]: ` step ${n}\n`, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'look', arguments: `{"n":${n}}` } }] });
        const replies = [call(1), call(2), { role: 'assistant', content: 'Done.', [field]: 'wrap up' }, { role: 'assistant', content: 'Again.' }];
        const sent = [];
        const shown = [];
        agent.onReasoning = (t) => shown.push(t);
        global.fetch = vi.fn(async (_url, init) => { sent.push(JSON.parse(init.body).messages); return okResponse(replies.shift()); });
        await agent.processMessage('first');
        await agent.processMessage('second');
        return { sent, shown, agent };
    }
    const reasoningIn = (messages) => messages.map(m => [m.reasoning, m.reasoning_content]).flat().filter(Boolean);

    it.each(['reasoning', 'reasoning_content'])('sends `%s` back as it arrived until the turn ends, and still shows it', async (field) => {
        const { sent, shown, agent } = await run(field, { replay_reasoning: true });
        expect(sent).toHaveLength(4);
        expect(sent[1].filter(m => m.role === 'assistant').map(m => m[field])).toEqual([' step 1\n']);
        expect(sent[2].filter(m => m.role === 'assistant').map(m => m[field])).toEqual([' step 1\n', ' step 2\n']);
        expect(reasoningIn(sent[2])).toHaveLength(2);
        expect(reasoningIn(sent[3])).toEqual([]);
        expect(shown).toEqual(['step 1', 'step 2', 'wrap up']);
        expect(reasoningIn(agent.messages)).toEqual([]);
    });

    it('sends none without the setting', async () => {
        const { sent } = await run('reasoning', {});
        expect(sent.flatMap(reasoningIn)).toEqual([]);
    });
});
