// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ChatUI, spokenAnswer } from '../ui/chat-ui.js';
import { buildChatPanel } from '../ui/layout.js';
import { chatStylesheets } from '../ui/deps.js';
import { Agent } from '../src/agent.js';
import { ToolRegistry } from '../src/tool-registry.js';

const CONFIG = {
    llm_models: [{ value: 'a', label: 'Model A', endpoint: 'https://example.org/v1', api_key: 'k' }, { value: 'b', label: 'Model B' }],
    llm_model: 'a',
    welcome: { message: 'Hello', examples: ['First question'] },
};

function mountUI(config = CONFIG) {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const mount = buildChatPanel(parent, { placeholder: 'Ask about this area' });
    const agent = new Agent(config, new ToolRegistry());
    return { parent, mount, agent, ui: new ChatUI(agent, config, mount) };
}

describe('buildChatPanel', () => {
    it('builds the elements ChatUI mounts into, docked by default', () => {
        const parent = document.createElement('div');
        const m = buildChatPanel(parent, { placeholder: 'Ask' });
        expect(m.container.id).toBe('chat-container');
        expect(m.container.classList.contains('chat-docked')).toBe(true);
        expect(m.input.tagName).toBe('TEXTAREA');
        expect(m.input.placeholder).toBe('Ask');
        expect(m.mic.hidden).toBe(true);
        expect(m.footerRight.querySelector('#model-selector')).not.toBe(null);
        expect(parent.firstElementChild).toBe(m.container);
    });

    it('can build the floating panel', () => {
        const m = buildChatPanel(document.createElement('div'), { docked: false });
        expect(m.container.classList.contains('chat-docked')).toBe(false);
    });
});

describe('ChatUI on a buildChatPanel mount', () => {
    it('wires the send button, model list, welcome and footer toggles', () => {
        const { mount, ui } = mountUI();
        expect(mount.send.textContent).toBe('Send');
        expect([...mount.footerRight.querySelectorAll('#model-selector option')].map(o => o.value)).toEqual(['a', 'b']);
        expect(mount.messages.querySelector('.welcome-example-btn').textContent).toBe('First question');
        expect(mount.footerRight.querySelector('#auto-approve-btn')).not.toBe(null);
        // no layer panel: export goes in the footer
        expect(mount.footerRight.querySelector('#export-btn')).not.toBe(null);
        expect(ui.busy).toBe(false);
    });

    it('turns the send button into Stop while busy, and Stop aborts the agent', () => {
        const { mount, ui, agent } = mountUI();
        let aborted = 0;
        agent.abort = () => { aborted++; };
        ui.busy = true;
        ui._syncInputControls();
        expect(mount.send.textContent).toBe('■');
        expect(mount.send.classList.contains('stop')).toBe(true);
        mount.send.click();
        expect(aborted).toBe(1);
    });

    it('tells a screen reader when a turn starts, answers, stops or fails, and names its icon buttons', async () => {
        const { mount, ui, agent } = mountUI();
        const said = [];
        const announce = ui._announce.bind(ui);
        ui._announce = (t) => { announce(t); said.push(ui.liveEl.textContent); };
        const ask = async (process) => { said.length = 0; agent.processMessage = process; mount.input.value = 'q'; await ui.handleSend(); return [...said]; };

        expect(ui.liveEl.getAttribute('role')).toBe('status');
        expect(mount.messages.contains(ui.liveEl)).toBe(false);
        expect(mount.input.getAttribute('aria-label')).toBe('Message');
        expect(await ask(async () => {
            expect(mount.send.getAttribute('aria-label')).toBe('Stop');
            return { response: 'About 26%.' };
        })).toHaveLength(2);
        expect(said[0]).toBe('Working on it.');
        // Markdown needs the page's library, so what is said is checked on its HTML.
        const answer = document.createElement('div');
        answer.innerHTML = '<p>About <b>26%</b>.</p><table><tr><td>1</td></tr></table><pre>SELECT 1</pre><p>Done.</p><div class="answer-actions">CSV</div>';
        expect(spokenAnswer(answer)).toBe('About 26%. (table) (code) Done.');
        answer.innerHTML = `<p>${'word '.repeat(300)}</p>`;
        expect(spokenAnswer(answer)).toMatch(/word… The full answer is in the chat\.$/);
        expect(mount.send.hasAttribute('aria-label')).toBe(false);
        expect((await ask(async () => ({ response: null, cancelled: true }))).at(-1)).toBe('Query cancelled.');
        const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect((await ask(async () => { throw new Error('Bad key'); })).at(-1)).toBe('Bad key');
        silence.mockRestore();

        const auto = mount.footerRight.querySelector('#auto-approve-btn');
        expect(auto.getAttribute('aria-pressed')).toBe('true');
        auto.click();
        expect(auto.getAttribute('aria-pressed')).toBe('false');
        ui.startTurn();
        ui.showToolProposal([{ function: { name: 'query', arguments: '{}' } }], '', 1, false);
        expect(said.at(-1)).toBe('Waiting for your approval to run query.');
    });

    it('puts result controls under the answer of a finished turn, and none after a cancelled one', async () => {
        const { mount, ui, agent } = mountUI();
        ui.addResultAction(() => Object.assign(document.createElement('button'), { textContent: 'CSV' }));
        let outcome = { response: 'An answer' };
        agent.processMessage = async () => {
            ui.currentTurn.results.push({ name: 'query', success: true, result: '| a |' });
            return outcome;
        };
        mount.input.value = 'How many?';
        await ui.handleSend();
        const answer = mount.messages.querySelector('.chat-message.assistant:not(.welcome-message)');
        expect(answer.querySelector('.answer-actions button').textContent).toBe('CSV');

        outcome = { cancelled: true };
        mount.input.value = 'Again';
        await ui.handleSend();
        expect(mount.messages.querySelectorAll('.answer-actions').length).toBe(1);
    });

    it('appends host elements to the message list', () => {
        const { mount, ui } = mountUI();
        const card = document.createElement('section');
        card.className = 'card';
        expect(ui.addElement(card)).toBe(card);
        expect(mount.messages.lastElementChild).toBe(card);
    });
});

describe('ChatUI.exportRow', () => {
    it('places the export button in the row a host returns', () => {
        const row = document.createElement('div');
        class HostUI extends ChatUI {
            exportRow() { return row; }
        }
        const parent = document.createElement('div');
        const mount = buildChatPanel(parent);
        new HostUI(new Agent(CONFIG, new ToolRegistry()), CONFIG, mount);
        const btn = row.querySelector('#export-btn');
        expect(btn).not.toBe(null);
        expect(btn.className).toBe('panel-btn');
        expect(mount.footerRight.querySelector('#export-btn')).toBe(null);
    });
});

describe('chatStylesheets', () => {
    it('lists chat.css, and chat-docked.css when docked, next to the module', () => {
        const [a, b] = chatStylesheets();
        expect(a).toMatch(/\/ui\/chat\.css$/);
        expect(b).toMatch(/\/ui\/chat-docked\.css$/);
        expect(chatStylesheets({ docked: false })).toHaveLength(1);
    });
});

describe('ChatUI footer links', () => {
    class HostUI extends ChatUI {
        footerLinks(links) {
            return [
                { href: '#data', label: 'Data', className: 'data-link', title: 'The datasets this app uses' },
                { href: 'https://example.org/help', label: 'Help', external: true },
            ];
        }
    }

    function mountHost(config) {
        const mount = buildChatPanel(document.createElement('div'));
        const agent = new Agent(config, new ToolRegistry());
        return { mount, ui: new HostUI(agent, config, mount) };
    }

    it('puts the host links first, in order, then About and GitHub', () => {
        const { ui } = mountHost({ ...CONFIG, links: { docs: 'https://example.org/docs', github: 'https://github.com/x/y' } });
        const labels = [...ui.footerEl.querySelectorAll('a.footer-link')].map((a) => a.textContent || a.className);
        expect(labels.slice(0, 3)).toEqual(['Data', 'Help', 'About']);
        expect(ui.footerEl.querySelector('a.github-link')).not.toBe(null);
    });

    it('adds host links without a links config, opening only external ones in a new tab', () => {
        const { ui } = mountHost(CONFIG);
        const [data, help] = ui.footerEl.querySelectorAll('a.footer-link');
        expect(data.getAttribute('href')).toBe('#data');
        expect(data.classList.contains('data-link')).toBe(true);
        expect(data.target).toBe('');
        expect(help.target).toBe('_blank');
        expect(help.rel).toBe('noopener noreferrer');
    });

    it('adds nothing by default', () => {
        const { ui } = mountUI();
        expect(ui.footerEl.querySelectorAll('a.footer-link')).toHaveLength(0);
    });

    it('leaves the footer to the app header when it absorbs the links', () => {
        const mount = buildChatPanel(document.createElement('div'));
        mount.linksAbsorbed = true;
        const ui = new HostUI(new Agent(CONFIG, new ToolRegistry()), CONFIG, mount);
        expect(ui.footerEl.querySelectorAll('a.footer-link')).toHaveLength(0);
    });
});

describe('a user message', () => {
    it('keeps its line breaks and indentation (#13)', () => {
        const style = document.createElement('style');
        style.textContent = readFileSync('ui/chat.css', 'utf8');
        document.head.appendChild(style);
        const { ui } = mountUI();
        const text = 'Use this:\n\ndef f(x):\n    return x';
        ui.addMessage('user', text);
        const el = [...document.querySelectorAll('.chat-message.user')].at(-1);
        expect(el.textContent).toBe(text);
        expect(getComputedStyle(el).whiteSpace).toBe('pre-wrap');
        style.remove();
    });
});
