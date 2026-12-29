// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChatUI } from '../ui/chat-ui.js';
import { buildChatPanel } from '../ui/layout.js';
import { Agent } from '../src/agent.js';
import { ToolRegistry } from '../src/tool-registry.js';

const CONFIG = { llm_models: [{ value: 'a', label: 'A', endpoint: 'https://example.org/v1', api_key: 'k' }], llm_model: 'a', welcome: { message: 'Hello' } };

function mount() {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const m = buildChatPanel(parent);
    const agent = new Agent(CONFIG, new ToolRegistry());
    const ui = new ChatUI(agent, CONFIG, m);
    return { m, agent, ui, btn: m.footerRight.querySelector('#new-chat-btn') };
}
const ask = async (ui, agent, text = 'How many?') => {
    agent.processMessage = async (t) => { agent.messages.push({ role: 'user', content: t }, { role: 'assistant', content: 'Five.' }); return { response: 'Five.' }; };
    ui.inputEl.value = text;
    await ui.handleSend();
};

afterEach(() => vi.restoreAllMocks());

describe('New chat', () => {
    it('is offered once there is a conversation, and waits for a running turn', async () => {
        const { ui, agent, btn } = mount();
        expect(btn.hidden).toBe(true);
        let finish;
        agent.processMessage = () => new Promise(r => { finish = r; });
        ui.inputEl.value = 'Hi';
        const turn = ui.handleSend();
        expect([btn.hidden, btn.disabled, ui.newChat()]).toEqual([false, true, false]);
        finish({ response: 'Hello.' });
        await turn;
        expect(btn.disabled).toBe(false);
    });

    it('clears the messages, the history, a paused turn and the export\'s record, and keeps the rest', async () => {
        const { ui, agent, m, btn } = mount();
        await ask(ui, agent);
        agent.suspendedTurn = { turnMessages: [] };
        ui.inputEl.value = 'half typed';
        const ok = vi.spyOn(window, 'confirm').mockReturnValue(true);
        btn.click();
        expect(ok.mock.calls[0][0]).toMatch(/export it first/);
        expect(agent.messages).toEqual([]);
        expect(agent.suspendedTurn).toBeNull();
        expect(ui._session().turns).toEqual([]);
        expect([...m.messages.children].map(e => e.textContent.trim())).toEqual(['Hello']);
        expect([btn.hidden, m.send.textContent, m.input.value]).toEqual([true, 'Send', 'half typed']);
        await ask(ui, agent, 'Again?');
        expect(ui._session().turns.map(t => t.prompt)).toEqual(['Again?']);
    });

    it('does nothing when the visitor says no', async () => {
        const { ui, agent, m, btn } = mount();
        await ask(ui, agent);
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        btn.click();
        expect(agent.messages).toHaveLength(2);
        expect(m.messages.querySelector('.chat-message.user')).not.toBeNull();
    });
});
