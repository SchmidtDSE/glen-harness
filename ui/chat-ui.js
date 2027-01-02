/**
 * ChatUI - Thin UI shell for the chat interface.
 *
 * Owns all DOM manipulation. Consumes events from Agent.
 * Renders collapsible tool-call blocks (VSCode Copilot-inspired).
 *
 * Extracted from geo-agent's app/chat-ui.js. The host builds the DOM it
 * mounts into (geo-agent's layout-manager, or buildChatPanel in ./layout.js)
 * and may override exportRow() to place the export button elsewhere, and
 * exportSections() and exportCss() to put its own sections in the export.
 */

import { sqlArg } from '../src/tool-registry.js';
import {
    DEFAULT_USER_ENDPOINT, STORAGE_KEY_API, STORAGE_KEY_ENDPOINT, STORAGE_KEY_MODEL,
    buildUserModels, fetchModelEntries, loadUserSettings, defaultUserModel,
} from '../src/llm-models.js';
import { STORAGE_KEY_MCP_TOKEN } from '../src/mcp-token.js';
import { githubIcon, leafIcon, micIcon, stopIcon } from './icons.js';

import { renderMarkdown, scrubCredentials, REDACTED_KEYS } from './markdown.js';
import { resolveExportConfig } from './export-config.js';

/*
 * The session export (export-report.js: the report builder, the DuckDB setup
 * block and the R and Python wrappers) loads only when someone exports, with
 * import() in exportHtml(). An app with `"export": false` never loads it.
 */
let exportReportModule = null;
function loadExportReport() {
    exportReportModule ??= import('./export-report.js').catch((err) => {
        exportReportModule = null; // let the next click retry
        throw err;
    });
    return exportReportModule;
}

/** Default target of the `links.carbon` footer link. */
export const CARBON_DASHBOARD_URL = 'https://carbon-api.nrp-nautilus.io/';

// Re-exported so existing importers keep resolving them here. The export's
// heavier helpers are imported from ./export-report.js directly.
export { renderMarkdown, scrubCredentials, REDACTED_KEYS, resolveExportConfig };


/** The most of an answer read out unasked; the whole of it is in the message list. */
const SPOKEN_CHARS = 600;

/**
 * An answer as a screen reader is told it: its prose, with a table or code
 * block named rather than read, cut at a word.
 */
export function spokenAnswer(el) {
    const copy = el.cloneNode(true);
    copy.querySelectorAll('.answer-actions').forEach(n => n.remove());
    copy.querySelectorAll('table').forEach(n => { n.textContent = '(table)'; });
    copy.querySelectorAll('pre').forEach(n => { n.textContent = '(code)'; });
    const text = [...copy.children].map(n => n.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ')
        || copy.textContent.trim();
    if (text.length <= SPOKEN_CHARS) return text;
    return `${text.slice(0, SPOKEN_CHARS).replace(/\s+\S*$/, '')}… The full answer is in the chat.`;
}

export class ChatUI {
    /**
     * @param {import('../src/agent.js').Agent} agent
     * @param {Object} config  - app config (for model list)
     * @param {Object} mount   - DOM refs from the host layout (see ./layout.js)
     *   {
     *     container, messages, input, send, mic, header, footer, footerRight,
     *   }
     * @param {Object} [mapManager] - geo-agent's MapManager, used by the
     *   HTML export to embed the final map state; optional so tests and
     *   headless harnesses can construct a ChatUI without a live map.
     * @param {Object} [chartRenderer] - geo-agent's ChartRenderer,
     *   used by the HTML export to re-draw each chart as a figure
     *   (exportFigure) and, for a chart that follows the host's settings, to
     *   give its query at the settings shown (exportQuery); null when the app
     *   has charts off.
     */
    constructor(agent, config, mount, mapManager = null, chartRenderer = null) {
        this.agent = agent;
        this.config = config;
        // Export settings (opt-out + endpoint), resolved once — initExportButton
        // needs them before any DOM is built.
        this.exportConfig = resolveExportConfig(config);
        this.mapManager = mapManager;
        this.chartRenderer = chartRenderer;
        // Set by main.js; the export cites the datasets a session used from it.
        this.catalog = null;
        this.busy = false;
        // Functions that add controls under a tool result (addResultAction).
        this._resultActions = [];

        // Cache DOM refs from layout-manager (no getElementById here).
        this.container = mount.container;
        this.messagesEl = mount.messages;
        this.inputEl = mount.input;
        this.sendBtn = mount.send;
        this.micBtn = mount.mic;
        this.toggleBtn = mount.container.querySelector('#chat-toggle');  // floating-mode only
        this.headerEl = mount.header;
        this.footerEl = mount.footer;
        this.footerRightEl = mount.footerRight;
        // True when the app header already renders `links` as top-level nav.
        this.linksAbsorbed = Boolean(mount.linksAbsorbed);
        this.modelSelector = mount.footerRight.querySelector('#model-selector');

        // Voice input state. The voice + transcriber modules are loaded
        // lazily via dynamic import() — only when `config.transcription_model`
        // is set. Apps without voice pay zero bytes for audio code.
        this.voice = null;
        this.transcriber = null;
        this.recording = false;

        this.init();
    }

    /* ------------------------------------------------------------------ */
    /*  Initialisation                                                     */
    /* ------------------------------------------------------------------ */

    init() {
        // What a screen reader is told as a turn goes on (_announce). Beside
        // the message list, not in it, so clearing or hiding the list leaves it.
        this.liveEl = document.createElement('div');
        this.liveEl.className = 'chat-live';
        this.liveEl.setAttribute('role', 'status');
        this.liveEl.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap';
        this.messagesEl.after(this.liveEl);
        if (!this.inputEl.getAttribute('aria-label')) this.inputEl.setAttribute('aria-label', 'Message to the assistant');

        // Default placeholder, restored by _syncInputControls when not paused.
        this._defaultPlaceholder = this.inputEl.placeholder;

        // The send button is a 3-state control:
        //   idle           → "Send"      (click/Enter sends a new message)
        //   busy           → "■" Stop    (click/Esc aborts the in-flight turn)
        //   suspended+idle → "Continue"  (click/Enter resumes the paused turn;
        //                                 typing a steer first resumes with it)
        // While busy it aborts; otherwise it sends/resumes via handleSend.
        this.sendBtn.addEventListener('click', () => {
            if (this.busy) this.agent.abort();
            else this.handleSend();
        });

        // Abandon control — shown only while a turn is suspended (and not busy).
        // Discards the preserved work so the next message starts a fresh turn,
        // instead of being folded into the old turn as a steer.
        this.abandonBtn = document.createElement('button');
        this.abandonBtn.id = 'chat-abandon';
        this.abandonBtn.type = 'button';
        this.abandonBtn.textContent = '✕';
        this.abandonBtn.title = 'Discard the paused work and start fresh';
        this.abandonBtn.setAttribute('aria-label', 'Discard the paused work and start fresh');
        this.abandonBtn.hidden = true;
        this.abandonBtn.addEventListener('click', () => this.abandonSuspendedTurn());
        this.sendBtn.parentNode.insertBefore(this.abandonBtn, this.sendBtn);
        this._syncInputControls();
        this.inputEl.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                this.handleSend();
            }
        });
        this.inputEl.addEventListener('input', () => this._autoResizeInput());

        // Wire collapse toggle
        this.toggleBtn?.addEventListener('click', () => {
            this.container.classList.toggle('collapsed');
        });

        // Populate model selector
        this.populateModelSelector();
        this.modelSelector?.addEventListener('change', () => {
            this.agent.setModel(this.modelSelector.value);
            // setModel cleared any reasoning override; reflect the new model's
            // capability + default in the toggle.
            this.syncReasoningToggle();
        });

        // Voice input (only initialised when a transcription model is
        // configured — otherwise the mic stays hidden and the audio JS
        // modules are never loaded).
        this.initVoiceInput();

        // If in user-provided API key mode, add settings button
        if (this.config._userProvidedMode) {
            this.initSettingsUI();
            // If no API key or model is saved yet, show the setup prompt;
            // otherwise look up the model's context window for its history
            // limit (glen-harness#30).
            const userModel = this.config.llm_models?.[0];
            if (!userModel) {
                this.showSettingsPanel();
            } else {
                this._attachContextLength(userModel, userModel.api_key).catch(() => {});
            }
        }

        // Auto-approve toggle (always shown)
        this.initAutoApproveToggle();

        // Reasoning on/off toggle (shown only for reasoning-capable models)
        this.initReasoningToggle();

        // Export-to-HTML button (unless the app opted out)
        this.initExportButton();

        // Clears the conversation, once there is one
        this.initNewChatButton();

        // Optional header/footer links (github, docs, carbon)
        this.initLinks();

        // Wire agent callbacks
        this.agent.onThinkingStart = () => this.showThinking();
        this.agent.onThinkingEnd = () => this.hideThinking();
        this.agent.onReasoning = (text, iter) => this.showReasoning(text, iter);
        this.agent.onToolProposal = (calls, text, iter, autoApproved) =>
            this.showToolProposal(calls, text, iter, autoApproved);
        this.agent.onToolExecuting = (calls) => this.showToolExecuting(calls);
        this.agent.onToolResults = (results, iter) => this.showToolResults(results, iter);
        this.agent.onError = (err) => this.addMessage('error', err);
        this.agent.onRetry = (err, { attempt, of, waitMs } = {}) => {
            const reason = err?.timedOut ? 'timeout' : (err?.status ? `HTTP ${err.status}` : 'network error');
            const when = waitMs ? ` in ${Math.round(waitMs / 1000)} s` : '';
            const count = of > 1 ? ` (${attempt} of ${of})` : '';
            this.addMessage('system', `Transient ${reason}. Retrying${when}${count}…`);
        };

        this.agent.onOutage = (waitMs) =>
            this.addMessage('system', `The data server is not answering. Trying again in ${Math.round(waitMs / 1000)} s…`);

        // Render welcome message if configured
        this.renderWelcome();
    }

    populateModelSelector() {
        if (!this.modelSelector) return;
        this.modelSelector.innerHTML = '';
        const models = this.config.llm_models || [];
        models.forEach(m => {
            const opt = document.createElement('option');
            opt.value = m.value;
            opt.textContent = m.label || m.value;
            this.modelSelector.appendChild(opt);
        });
        if (models.length > 0) {
            this.modelSelector.value = this.agent.selectedModel;
        }
    }

    /* ------------------------------------------------------------------ */
    /*  Voice input                                                        */
    /* ------------------------------------------------------------------ */

    /**
     * Initialise voice input if the app config declares a transcription
     * model. Voice + transcriber modules are loaded via dynamic import() so
     * apps without voice pay zero bytes for audio code.
     *
     * Flow: record → stop → transcribe → drop text into the input field →
     * user reviews/edits and presses send. This decouples voice capability
     * from the active agent model: any model can be paired with any
     * transcription backend.
     */
    async initVoiceInput() {
        if (!this.micBtn) return;
        const transcriptionCfg = this.config.transcription_model;
        if (!transcriptionCfg?.value) {
            // No transcription model configured — mic stays hidden, no JS loaded.
            return;
        }

        let VoiceInput, Transcriber;
        try {
            ({ VoiceInput } = await import('./voice-input.js'));
            ({ Transcriber } = await import('./transcriber.js'));
        } catch (err) {
            console.error('[ChatUI] Failed to load voice modules:', err);
            return;
        }

        if (!VoiceInput.isSupported()) {
            // Browser lacks MediaRecorder / getUserMedia — leave mic hidden.
            return;
        }

        this.voice = new VoiceInput();
        this.transcriber = new Transcriber(transcriptionCfg);
        this.micBtn.hidden = false;

        this.micBtn.addEventListener('click', async () => {
            if (this.busy) return;
            if (!this.recording) {
                try {
                    await this.voice.start();
                    this.recording = true;
                    this._setMicState(true);
                } catch (err) {
                    console.error('[ChatUI] Mic start failed:', err);
                    this.addMessage('error', `Microphone error: ${err.message || err}`);
                }
                return;
            }
            // Stop → transcribe → place transcript in the input field.
            try {
                const audio = await this.voice.stop();
                this.recording = false;
                this._setMicState(false);

                const prevPlaceholder = this.inputEl.placeholder;
                this.inputEl.placeholder = 'Transcribing…';
                this.inputEl.disabled = true;
                try {
                    const transcript = await this.transcriber.transcribe(audio);
                    // Append to any existing text so users can prefix/suffix.
                    const existing = this.inputEl.value;
                    this.inputEl.value = existing
                        ? `${existing} ${transcript}`.trim()
                        : transcript;
                    this._autoResizeInput();
                } finally {
                    this.inputEl.placeholder = prevPlaceholder;
                    this.inputEl.disabled = false;
                    this.inputEl.focus();
                }
            } catch (err) {
                console.error('[ChatUI] Mic stop / transcription failed:', err);
                this.addMessage('error', `Voice input error: ${err.message || err}`);
                this.recording = false;
                this._setMicState(false);
            }
        });
    }

    /** Mic button: icon, label and styling for recording vs. idle. */
    _setMicState(recording) {
        const label = recording ? 'Stop recording' : 'Record voice input';
        this.micBtn.classList.toggle('recording', recording);
        this.micBtn.innerHTML = recording ? stopIcon() : micIcon();
        this.micBtn.title = label;
        this.micBtn.setAttribute('aria-label', label);
    }

    /* ------------------------------------------------------------------ */
    /*  Welcome message                                                    */
    /* ------------------------------------------------------------------ */

    renderWelcome() {
        const welcome = this.config.welcome;
        if (!welcome) return;

        const el = document.createElement('div');
        el.className = 'chat-message assistant welcome-message';

        let html = '';
        if (welcome.message) {
            html += `<p>${this.escapeHtml(welcome.message)}</p>`;
        }
        if (welcome.examples?.length) {
            html += '<ul class="welcome-examples">';
            for (const ex of welcome.examples) {
                html += `<li><button class="welcome-example-btn">${this.escapeHtml(ex)}</button></li>`;
            }
            html += '</ul>';
        }

        el.innerHTML = html;

        // Click handler: populate input field
        el.querySelectorAll('.welcome-example-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                this.inputEl.value = btn.textContent;
                this._autoResizeInput();
                this.inputEl.focus();
            });
        });

        this.messagesEl.appendChild(el);
    }

    /* ------------------------------------------------------------------ */
    /*  Optional links: github, docs (header), carbon (footer left)        */
    /* ------------------------------------------------------------------ */

    initLinks() {
        const links = this.config.links || {};
        // The app header renders the same links as top-level nav when one is
        // configured; showing them here too would duplicate every entry.
        if (this.linksAbsorbed) return;

        // All links live in the footer-left zone in both floating and sidebar
        // modes. The header is kept link-free.
        const footer = this.footerEl;
        if (!footer) return;

        // Reverse append order: we prepend each link to the footer so that the
        // final left-to-right ordering is docs | github | carbon.
        // (prepend reverses insertion order — insert carbon first, then github,
        //  then docs.)

        if (links.carbon) {
            const a = document.createElement('a');
            a.href = typeof links.carbon === 'string' ? links.carbon : CARBON_DASHBOARD_URL;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.className = 'footer-link carbon-link';
            a.title = 'Carbon dashboard — energy use for this deployment';
            a.innerHTML = leafIcon(15);
            footer.prepend(a);
        }

        if (links.github) {
            const a = document.createElement('a');
            a.href = links.github;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.className = 'footer-link github-link';
            a.title = 'Source code';
            a.innerHTML = githubIcon(16);
            footer.prepend(a);
        }

        if (links.docs) {
            const a = document.createElement('a');
            a.href = links.docs;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.className = 'footer-link docs-link';
            a.textContent = 'About';
            a.title = 'Documentation';
            footer.prepend(a);
        }

        // The host's own links go first, in the order it lists them.
        for (const link of [...this.footerLinks(links)].reverse()) {
            const a = document.createElement('a');
            a.href = link.href;
            a.className = `footer-link${link.className ? ` ${link.className}` : ''}`;
            a.textContent = link.label;
            if (link.title) a.title = link.title;
            if (link.external) {
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
            }
            footer.prepend(a);
        }
    }

    /**
     * Extra text links for the left of the chat footer, before About, GitHub
     * and the carbon dashboard. Hosts override this; glen adds its data
     * sources page here.
     * @param {Object} links - the app's `links` config, or {} without one
     * @returns {Array<{href: string, label: string, title?: string,
     *   className?: string, external?: boolean}>}
     */
    footerLinks(links) {
        return [];
    }

    /**
     * The host app's build, for the export's "Generated with GLEN <version>"
     * line. Hosts override this; glen returns its own tag. Null falls back to
     * the harness's tag, read off this module's URL.
     * @returns {string|null}
     */
    appVersion() {
        return null;
    }

    /* ------------------------------------------------------------------ */
    /*  Settings panel: the visitor's LLM key (user-provided mode) and     */
    /*  MCP token (glen#442)                                                    */
    /* ------------------------------------------------------------------ */

    initSettingsUI() {
        const footer = this.footerRightEl;
        if (!footer || footer.querySelector('#settings-btn')) return;

        const btn = document.createElement('button');
        btn.id = 'settings-btn';
        btn.title = 'API settings';
        btn.textContent = '⚙';
        btn.addEventListener('click', () => this.toggleSettingsPanel());
        footer.prepend(btn);
    }

    /**
     * Offer an MCP token field in the settings panel (SchmidtDSE/glen#442).
     * The host calls this only when a visitor's token would be sent: a
     * cross-origin MCP server the deployment gave no token
     * (see userTokenApplies in src/mcp-token.js).
     *
     * @param {Object} opts
     * @param {boolean} opts.authFailed - the server refused us at boot
     * @param {(token: string) => Promise<void>} opts.apply - use a saved or
     *   cleared token (reconnect, or reload after a refused boot)
     */
    enableMcpToken({ authFailed = false, apply } = {}) {
        this._mcpToken = { apply };
        // The ⚙ button appears when there is something to set: always in
        // user-provided mode, otherwise once the server has refused us or a
        // token is already saved (so it can be changed or cleared).
        if (this.config._userProvidedMode || authFailed || localStorage.getItem(STORAGE_KEY_MCP_TOKEN)) {
            this.initSettingsUI();
        }
        if (authFailed) {
            this.addMessage('system',
                'The data server needs an access token, so data queries will fail. '
                + 'Ask the app\'s operator for a token and enter it under ⚙ settings.');
            this.showSettingsPanel();
        } else if (document.getElementById('api-settings-panel')) {
            // Already open (user-provided mode's first visit): add the field.
            this.showSettingsPanel();
        }
    }

    toggleSettingsPanel() {
        const existing = document.getElementById('api-settings-panel');
        if (existing) {
            existing.remove();
            return;
        }
        this.showSettingsPanel();
    }

    showSettingsPanel() {
        // Remove any existing panel
        document.getElementById('api-settings-panel')?.remove();

        const llmConfig = this.config.llm || {};
        const showLLM = !!this.config._userProvidedMode;
        const showMcp = !!this._mcpToken;
        const saved = loadUserSettings();
        const savedKey = saved.apiKey;
        const savedEndpoint = saved.endpoint
            || llmConfig.default_endpoint || DEFAULT_USER_ENDPOINT;
        const savedMcpToken = localStorage.getItem(STORAGE_KEY_MCP_TOKEN) || '';
        const MASK = '•'.repeat(8);

        const panel = document.createElement('div');
        panel.id = 'api-settings-panel';
        panel.innerHTML = `
            <div class="settings-title">API Settings</div>
            ${showLLM ? `
            <label class="settings-label" for="settings-endpoint">Endpoint</label>
            <input id="settings-endpoint" type="url"
                   placeholder="https://openrouter.ai/api/v1" spellcheck="false">
            <label class="settings-label" for="settings-api-key">API Key</label>
            <input id="settings-api-key" type="password" placeholder="sk-..." spellcheck="false">
            <label class="settings-label" for="settings-model">Model</label>
            <input id="settings-model" type="text" list="settings-model-options"
                   spellcheck="false" autocomplete="off">
            <datalist id="settings-model-options"></datalist>` : ''}
            ${showMcp ? `
            <label class="settings-label" for="settings-mcp-token">Data server token</label>
            <input id="settings-mcp-token" type="password" placeholder="from the app's operator"
                   spellcheck="false" autocomplete="off">` : ''}
            <div class="settings-actions">
                <button id="settings-save" class="settings-save-btn">Save</button>
                <button id="settings-cancel" class="settings-cancel-btn">Cancel</button>
            </div>
            <div class="settings-hint">
                ${showLLM ? '<span id="settings-llm-hint">Keys are stored in your browser only and never sent to this server.</span>' : ''}
                ${showMcp ? 'The data server token is stored in your browser and sent only to the data server. Clear it to remove it.' : ''}
            </div>
        `;

        // Saved values go in as properties, not markup: escapeHtml leaves
        // quotes alone, so it cannot guard an attribute. Saved secrets show
        // as a mask that clears on focus.
        const field = (id) => panel.querySelector(id);
        const masked = (input, has) => {
            if (!input || !has) return;
            input.value = MASK;
            input.addEventListener('focus', () => { if (input.value === MASK) input.value = ''; }, { once: true });
        };
        if (showLLM) {
            field('#settings-endpoint').value = savedEndpoint;
            field('#settings-model').value = saved.model;
            masked(field('#settings-api-key'), !!savedKey);
        }
        masked(field('#settings-mcp-token'), !!savedMcpToken);

        // Insert before messages area
        this.messagesEl.parentNode.insertBefore(panel, this.messagesEl);

        // Suggest the endpoint's own models (OpenRouter's catalog is public).
        // Typing any other id still works; a failed fetch leaves no suggestions.
        if (showLLM) {
            const endpointInput = field('#settings-endpoint');
            const suggest = () => {
                const ep = endpointInput.value.trim();
                // The endpoint's default model fills the placeholder, so an
                // empty field says what it will use (glen-harness#30).
                const dflt = defaultUserModel(ep);
                field('#settings-model').placeholder = dflt
                    ? `${dflt} (default)`
                    : 'a model id this endpoint serves';
                this._suggestModels(panel, ep, savedKey);
            };
            endpointInput.addEventListener('change', suggest);
            suggest();
        }

        field('#settings-save').addEventListener('click', () => {
            if (showLLM) {
                const endpoint = field('#settings-endpoint').value.trim();
                const apiKey = field('#settings-api-key').value.trim();
                const model = field('#settings-model').value.trim();
                if (!apiKey || apiKey === MASK) {
                    // No change to key if user didn't type a new one
                    if (!savedKey) {
                        field('#settings-api-key').style.borderColor = '#dc3545';
                        return;
                    }
                } else {
                    localStorage.setItem(STORAGE_KEY_API, apiKey);
                }
                if (endpoint) localStorage.setItem(STORAGE_KEY_ENDPOINT, endpoint);
                if (model) localStorage.setItem(STORAGE_KEY_MODEL, model);
                else localStorage.removeItem(STORAGE_KEY_MODEL);
                this.applyUserLLMConfig();
            }
            if (showMcp) {
                const token = field('#settings-mcp-token').value.trim();
                if (token !== MASK && token !== savedMcpToken) {
                    if (token) localStorage.setItem(STORAGE_KEY_MCP_TOKEN, token);
                    else localStorage.removeItem(STORAGE_KEY_MCP_TOKEN);
                    this._applyMcpToken(token);
                }
            }
            panel.remove();
        });

        field('#settings-cancel').addEventListener('click', () => {
            panel.remove();
        });
    }

    /** Hand a saved or cleared MCP token to the host and report the outcome. */
    async _applyMcpToken(token) {
        try {
            await this._mcpToken?.apply(token);
            this.addMessage('system', token ? 'Connected to the data server with your token.' : 'Data server token removed.');
        } catch (err) {
            this.addMessage('error', `The data server did not accept the token: ${err?.message || err}`);
        }
    }

    /**
     * Fill the settings panel's model suggestions from `<endpoint>/models`:
     * models that can call tools (fetchModelEntries). The key is sent only to
     * the endpoint the user typed, where it goes anyway.
     */
    async _suggestModels(panel, endpoint, apiKey) {
        const list = panel.querySelector('#settings-model-options');
        if (!list) return;
        const token = (this._suggestToken = (this._suggestToken || 0) + 1);
        const entries = endpoint ? await fetchModelEntries(endpoint, { apiKey }) : [];
        if (token !== this._suggestToken) return;   // a newer endpoint was typed
        list.replaceChildren(...entries.map(({ id }) => {
            const opt = document.createElement('option');
            opt.value = id;
            return opt;
        }));
    }

    /**
     * Rebuild llm_models from localStorage and update the agent. The chosen
     * model's context window, when its endpoint lists one, sets the history
     * limit (glen-harness#30); that lookup finishes after the model is set.
     */
    applyUserLLMConfig() {
        const saved = loadUserSettings();
        const built = buildUserModels(this.config.llm || {}, saved);
        if (!built) {
            this.config.llm_models = [];
            this.config.llm_model = null;
            this.populateModelSelector();
            return;
        }

        this.config.llm_models = built.llm_models;
        this.config.llm_model = built.llm_model;
        if (built.transcription_model) this.config.transcription_model = built.transcription_model;
        this.agent.config = this.config;
        this.agent.setModel(this.config.llm_model);
        this.populateModelSelector();
        this.syncReasoningToggle();
        return this._attachContextLength(built.llm_models[0], saved.apiKey);
    }

    /** Set a user model's `context_length` from its endpoint's list, if listed. */
    async _attachContextLength(model, apiKey) {
        const entries = await fetchModelEntries(model.endpoint, { apiKey });
        const ctx = entries.find(e => e.id === model.value)?.context_length;
        if (ctx) model.context_length = ctx;
    }

    /* ------------------------------------------------------------------ */
    /*  Auto-approve toggle                                                */
    /* ------------------------------------------------------------------ */

    initAutoApproveToggle() {
        const footer = this.footerRightEl;
        if (!footer) return;

        const initial = this.config.auto_approve ?? true;
        this.agent.autoApprove = initial;

        const btn = document.createElement('button');
        btn.id = 'auto-approve-btn';
        btn.title = 'Auto-approve tool calls (skip confirmation prompts)';
        btn.setAttribute('aria-label', 'Auto-approve tool calls');
        btn.setAttribute('aria-pressed', String(initial));
        btn.textContent = '⚡';
        btn.classList.toggle('active', initial);

        btn.addEventListener('click', () => {
            this.agent.autoApprove = !this.agent.autoApprove;
            btn.classList.toggle('active', this.agent.autoApprove);
            btn.setAttribute('aria-pressed', String(this.agent.autoApprove));
        });

        footer.prepend(btn);
    }

    /* ------------------------------------------------------------------ */
    /*  Reasoning on/off toggle                                            */
    /* ------------------------------------------------------------------ */

    /**
     * The effective reasoning state shown by the toggle: a per-conversation
     * user override if set, else the model's configured default, else `true`
     * (reasoning-capable models think by default).
     */
    reasoningState() {
        const mc = this.agent.getModelConfig();
        if (typeof this.agent.reasoningOverride === 'boolean') return this.agent.reasoningOverride;
        const dflt = this.agent._reasoningDefault(mc);
        return typeof dflt === 'boolean' ? dflt : true;
    }

    /** Reflect capability (show/hide) and current state (active class + title). */
    syncReasoningToggle() {
        const btn = this.reasoningBtn;
        if (!btn) return;
        // A model that offers reasoning levels gets the level selector in
        // place of the on/off toggle (#23).
        const mc = this.agent.getModelConfig();
        const levels = this.agent.reasoningLevels(mc);
        const select = this.reasoningSelect;
        if (select) {
            const showLevels = levels.length >= 2;
            select.style.display = showLevels ? '' : 'none';
            if (showLevels) {
                this._fillReasoningLevels(select, levels, this.agent.reasoningLevel(mc));
                btn.style.display = 'none';
                return;
            }
        }
        const capable = this.agent._reasoningCapable(mc);
        btn.style.display = capable ? '' : 'none';
        if (!capable) return;
        const on = this.reasoningState();
        btn.classList.toggle('active', on);
        btn.title = on
            ? 'Reasoning on — the model thinks before answering (slower, better on hard questions). Click for faster answers.'
            : 'Reasoning off — faster answers, may reduce quality on hard questions. Click to think first.';
    }

    initReasoningToggle() {
        const footer = this.footerRightEl;
        if (!footer) return;

        const btn = document.createElement('button');
        btn.id = 'reasoning-btn';
        btn.textContent = '🧠';
        btn.addEventListener('click', () => {
            this.agent.reasoningOverride = !this.reasoningState();
            this.syncReasoningToggle();
        });

        // Level selector for models that take a reasoning level (#23).
        const select = document.createElement('select');
        select.id = 'reasoning-effort';
        select.title = 'Reasoning level: lower answers faster, higher thinks longer on hard questions.';
        select.setAttribute('aria-label', 'Reasoning level');
        select.style.display = 'none';
        select.addEventListener('change', () => {
            this.agent.reasoningLevelOverride = select.value || null;
            this.syncReasoningToggle();
        });

        footer.prepend(select);
        footer.prepend(btn);
        this.reasoningBtn = btn;
        this.reasoningSelect = select;
        this.syncReasoningToggle();
    }

    /**
     * Fill the level selector with a model's levels and select the one in
     * effect: the user's pick, else the model service's default level.
     */
    _fillReasoningLevels(select, levels, current) {
        // Without a known default, a "default" entry stands for whatever the
        // model service applies, so the selector never claims a level.
        const known = current && levels.includes(current);
        const values = known ? levels : ['', ...levels];
        const key = values.join('|');
        if (select.dataset.levels !== key) {
            select.replaceChildren(...values.map(v => {
                const opt = document.createElement('option');
                opt.value = v;
                opt.textContent = `🧠 ${v || 'default'}`;
                return opt;
            }));
            select.dataset.levels = key;
        }
        select.value = known ? current : '';
    }

    /* ------------------------------------------------------------------ */
    /*  Export-to-HTML button                                              */
    /* ------------------------------------------------------------------ */

    initExportButton() {
        // Opt-out apps get no button at all, rather than a disabled one —
        // nothing left for a console to re-enable.
        if (!this.exportConfig?.enabled) return;

        // A host can place Export in a row of its own (geo-agent puts it
        // beside Upload above the layer list); otherwise it goes in the footer.
        const row = this.exportRow();
        const host = row || this.footerRightEl;
        if (!host) return;

        const btn = document.createElement('button');
        btn.id = 'export-btn';
        btn.className = row ? 'panel-btn' : '';
        btn.title = 'Save this conversation as a self-contained HTML document you can share or print.';
        btn.textContent = row ? '\u{1F4BE} Export session' : '\u{1F4BE}';
        btn.disabled = true;

        btn.addEventListener('click', () => {
            if (btn.disabled) return;
            this.exportHtml();
        });

        if (row) host.appendChild(btn);
        else host.prepend(btn);
        this._exportBtn = btn;

        // Observe messagesEl for the first real turn appearing; enable once
        // we see a .chat-message.user or an .agent-turn child, or the host
        // has sections of its own to export (hasExportSections).
        const refresh = () => {
            const hasTurn = !!this.messagesEl.querySelector(
                '.chat-message.user, .agent-turn'
            );
            btn.disabled = !hasTurn && !this.hasExportSections();
        };
        this._refreshExport = refresh;
        refresh();
        const observer = new MutationObserver(refresh);
        observer.observe(this.messagesEl, { childList: true, subtree: true });
    }

    /**
     * The New chat button, first in the footer and shown only once there is a
     * conversation to clear. It waits for a running turn: Stop ends that first.
     */
    initNewChatButton() {
        const footer = this.footerRightEl;
        if (!footer) return;
        const btn = document.createElement('button');
        btn.id = 'new-chat-btn';
        btn.type = 'button';
        btn.textContent = 'New chat';
        btn.title = 'Clear this conversation and start another';
        btn.hidden = true;
        btn.addEventListener('click', () => {
            if (this.busy || !this.confirmNewChat()) return;
            this.newChat();
        });
        footer.prepend(btn);
        this._newChatBtn = btn;
    }

    /** Ask before clearing, as a cleared conversation cannot be brought back. Hosts may override this. */
    confirmNewChat() {
        const keep = this.exportConfig?.enabled ? ' To keep a copy, cancel and export it first.' : '';
        return window.confirm(`Clear this conversation and start a new one?${keep}`);
    }

    /**
     * Start a new conversation: the messages, the agent's history and the
     * record behind the export are cleared and the welcome message is back.
     * The model, the toggles, a half-typed message and whatever the
     * conversation changed in the host, such as a map, stay as they are.
     * @returns {boolean} false while a turn is running
     */
    newChat() {
        if (this.busy) return false;
        this.agent.clearHistory();
        this.session = null;
        this.currentTurn = null;
        this.messagesEl.replaceChildren();
        this.renderWelcome();
        this._syncInputControls();
        this._announce('New chat.');
        this.inputEl.focus();
        return true;
    }

    /**
     * The row the export button joins, styled as a panel button, or null for
     * the chat footer. Hosts override this.
     * @returns {HTMLElement|null}
     */
    exportRow() {
        return null;
    }

    /* ------------------------------------------------------------------ */
    /*  Send handler                                                       */
    /* ------------------------------------------------------------------ */

    _autoResizeInput() {
        this.inputEl.style.height = 'auto';
        this.inputEl.style.height = this.inputEl.scrollHeight + 'px';
    }

    async handleSend() {
        if (this.busy) return;

        // Empty input resumes a paused turn (Continue); otherwise there's
        // nothing to send. A typed steer takes precedence over the canned resume.
        let text = this.inputEl.value.trim();
        if (!text) {
            if (!this.agent.suspendedTurn) return;
            text = 'continue';
        }

        // In user-provided mode, check for an API key and a model before sending
        if (this.config._userProvidedMode
            && (!localStorage.getItem(STORAGE_KEY_API) || !this.config.llm_models?.length)) {
            this.showSettingsPanel();
            return;
        }

        this.busy = true;
        this._syncInputControls();
        this.inputEl.value = '';
        this._autoResizeInput();

        // Esc anywhere on the page while busy → stop.
        const escHandler = (e) => {
            if (e.key === 'Escape') this.agent.abort();
        };
        document.addEventListener('keydown', escHandler);

        this.addMessage('user', text);
        this.startTurn();
        this._syncInputControls();   // the conversation has begun
        this._announce('Working on it.');
        const turnResults = this.currentTurn?.results ?? [];

        try {
            const { response, cancelled, accessRefused } = await this.agent.processMessage(text);

            if (cancelled) {
                this.endTurn('cancelled');
                this.addMessage('system', 'Query cancelled.');
            } else if (response) {
                this.endTurn('done');
                const answerEl = this.addMarkdown('assistant', response);
                this._addAnswerActions(answerEl, turnResults);
                this._announce(answerEl ? spokenAnswer(answerEl) : response);
                // a visitor who can give a token of their own is asked for it, as at start
                if (accessRefused && this._mcpToken) this.enableMcpToken({ authFailed: true, apply: this._mcpToken.apply });
            } else {
                this.endTurn('done');
            }
            // If the turn paused with work preserved (a checkpoint, or Stop
            // during the checkpoint summary), _syncInputControls() in finally
            // relabels the send button to "Continue" and reveals the abandon
            // control — the input area itself becomes the resume affordance.
        } catch (err) {
            console.error('[ChatUI] Error:', err);
            this.endTurn('error');
            const msg = err.message || String(err);
            const isNetworkOrTimeout =
                msg.toLowerCase().includes('fetch') ||
                msg.toLowerCase().includes('timed out') ||
                err.name === 'TypeError';
            this.addMessage('error', isNetworkOrTimeout
                ? 'LLM timeout or network error. Type "continue" to resume, or try selecting a different model if this persists.'
                : msg);
        } finally {
            const rec = this._recordCurrent();
            if (rec) rec.closed = true;
            this.busy = false;
            this._syncInputControls();
            document.removeEventListener('keydown', escHandler);
            this.inputEl.focus();
        }
    }

    /**
     * Reflect the current (busy / suspended / idle) state onto the input
     * controls. Single source of truth for the send button's three modes and
     * the abandon button's visibility, so the wiring lives in one place.
     */
    _syncInputControls() {
        const suspended = !this.busy && !!this.agent.suspendedTurn;
        this.sendBtn.classList.toggle('stop', this.busy);
        this.sendBtn.classList.toggle('continue', suspended);
        if (this.busy) {
            this.sendBtn.textContent = '■';
            this.sendBtn.title = 'Stop';
            this.sendBtn.setAttribute('aria-label', 'Stop');
        } else if (suspended) {
            this.sendBtn.removeAttribute('aria-label');
            this.sendBtn.textContent = 'Continue';
            this.sendBtn.title = 'Resume where the agent paused — or type a steer first';
        } else {
            this.sendBtn.removeAttribute('aria-label');
            this.sendBtn.textContent = 'Send';
            this.sendBtn.title = '';
        }
        this.abandonBtn.hidden = !suspended;
        if (this._newChatBtn) {
            this._newChatBtn.hidden = !this.session?.turns.length;
            this._newChatBtn.disabled = this.busy;
        }
        this.inputEl.placeholder = suspended
            ? 'Press Continue, or type a steer / choice to resume…'
            : this._defaultPlaceholder;
    }

    /**
     * Discard a suspended turn so the next message starts fresh rather than
     * being folded into the paused turn as a steer. Wired to the abandon (✕)
     * button, which is only visible while a turn is suspended.
     */
    abandonSuspendedTurn() {
        if (this.busy || !this.agent.suspendedTurn) return;
        this.agent.suspendedTurn = null;
        this._syncInputControls();
        this.addMessage('system', 'Discarded the paused work. Your next message starts a new turn.');
    }

    /* ------------------------------------------------------------------ */
    /*  Per-turn timeline                                                  */
    /* ------------------------------------------------------------------ */

    /**
     * Open a new agent-turn container. All subsequent agent events
     * (reasoning, tool proposals, tool results) route into it as compact
     * rows, and the whole container collapses to a one-liner when the
     * assistant's final answer arrives.
     */
    startTurn() {
        const container = document.createElement('details');
        container.className = 'agent-turn running';
        container.open = true;

        const summary = document.createElement('summary');
        summary.className = 'agent-turn-summary';
        summary.innerHTML = '<span class="agent-turn-label">Working</span><span class="loading-dots"></span>';

        const body = document.createElement('div');
        body.className = 'agent-turn-body';

        container.appendChild(summary);
        container.appendChild(body);
        this.messagesEl.appendChild(container);

        this.currentTurn = {
            container,
            summary,
            body,
            startedAt: Date.now(),
            rowsByIter: new Map(),
            stepCount: 0,
            // Every tool result of the turn, for the controls under the answer.
            results: [],
        };
        this.scrollToBottom();
    }

    /**
     * Close the current agent-turn container and rewrite its summary to a
     * one-liner: "▸ N steps · 12.3s ✓". Status may be 'done', 'error',
     * 'cancelled'.
     */
    endTurn(status = 'done') {
        const rec = this._recordCurrent();
        if (rec) rec.status = status;
        if (!this.currentTurn) return;
        this.removeThinkingRow();

        const { container, summary, body, startedAt, stepCount } = this.currentTurn;
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

        const icon = status === 'done' ? '✓' : '✕';
        const stepsLabel = stepCount === 0 ? '0 steps' :
                           stepCount === 1 ? '1 step' :
                           `${stepCount} steps`;

        summary.innerHTML =
            `<span class="agent-turn-icon ${status}">${icon}</span>` +
            `<span class="agent-turn-label">${stepsLabel} · ${elapsed}s</span>`;

        container.classList.remove('running');
        container.classList.add(status);

        // Empty turns (direct answer, no tools/reasoning) are noise — drop them.
        if (stepCount === 0 && status === 'done') {
            container.remove();
        } else {
            container.open = false;
        }

        this.currentTurn = null;
    }

    /* ------------------------------------------------------------------ */
    /*  Thinking row (transient, inside the current turn)                  */
    /* ------------------------------------------------------------------ */

    showThinking() {
        if (this.currentTurn) {
            this.removeThinkingRow();
            const row = document.createElement('div');
            row.className = 'agent-turn-row thinking';
            row.id = 'turn-thinking-row';
            row.innerHTML = '<span class="row-icon">·</span><span class="row-label">Thinking</span><span class="loading-dots"></span>';
            this.currentTurn.body.appendChild(row);
            this.scrollToBottom();
            return;
        }
        // Fallback for cases where no turn is active (shouldn't happen in normal flow).
        this.removeThinking();
        const el = document.createElement('div');
        el.className = 'chat-message assistant-thinking';
        el.id = 'thinking-indicator';
        el.innerHTML = 'Thinking<span class="loading-dots"></span>';
        this.messagesEl.appendChild(el);
        this.scrollToBottom();
    }

    hideThinking() {
        this.removeThinkingRow();
        this.removeThinking();
    }

    removeThinking() {
        document.getElementById('thinking-indicator')?.remove();
    }

    removeThinkingRow() {
        document.getElementById('turn-thinking-row')?.remove();
    }

    /* ------------------------------------------------------------------ */
    /*  Tool execution indicator (no-op now: state lives on the row)       */
    /* ------------------------------------------------------------------ */

    showToolExecuting(_calls) {
        // The tool row already shows a running spinner from showToolProposal
        // onward; no separate indicator needed in the timeline layout.
    }

    /* ------------------------------------------------------------------ */
    /*  Reasoning row                                                      */
    /* ------------------------------------------------------------------ */

    showReasoning(text, _iter) {
        if (!this.currentTurn) return;
        this.removeThinkingRow();

        const row = document.createElement('details');
        row.className = 'agent-turn-row reasoning';

        const summary = document.createElement('summary');
        summary.className = 'agent-turn-row-summary';
        summary.innerHTML = '<span class="row-icon">💭</span><span class="row-label">Reasoning</span>';

        const body = document.createElement('div');
        body.className = 'agent-turn-row-body';
        body.innerHTML = renderMarkdown(text);

        row.appendChild(summary);
        row.appendChild(body);
        this.currentTurn.body.appendChild(row);
        this.currentTurn.stepCount++;
        this.scrollToBottom();
    }

    /* ------------------------------------------------------------------ */
    /*  Tool proposal & results (merged into one mutable row per iter)     */
    /* ------------------------------------------------------------------ */

    /**
     * Create a tool row in 'running' state. If autoApproved is true the
     * call proceeds immediately; otherwise approval buttons are shown
     * inside the row body and the returned promise resolves when the user
     * decides.
     */
    showToolProposal(calls, reasoningText, iteration, autoApproved = false) {
        this._recordProposal(calls, iteration);
        if (!this.currentTurn) return Promise.resolve({ approved: true });
        this.removeThinkingRow();

        // Group repeated tool names for a compact label: "query ×3"
        const counts = new Map();
        for (const c of calls) {
            counts.set(c.function.name, (counts.get(c.function.name) || 0) + 1);
        }
        const namesLabel = [...counts.entries()]
            .map(([n, c]) => c > 1 ? `${n} ×${c}` : n)
            .join(', ');

        const row = document.createElement('details');
        row.className = 'agent-turn-row tool running';
        row.dataset.iter = String(iteration);

        const summary = document.createElement('summary');
        summary.className = 'agent-turn-row-summary';
        summary.innerHTML =
            '<span class="row-icon">⚙</span>' +
            `<span class="row-label">${this.escapeHtml(namesLabel)}</span>` +
            '<span class="row-status running"><span class="loading-dots"></span></span>';

        const body = document.createElement('div');
        body.className = 'agent-turn-row-body';

        // Optional plain-english description above the fold (shown for
        // non-auto-approve proposals so the user can decide).
        if (!autoApproved) {
            const desc = (reasoningText && reasoningText.trim())
                ? reasoningText.trim()
                : this.describeToolCalls(calls);
            if (desc) {
                const descHtml = renderMarkdown(desc);
                body.insertAdjacentHTML('beforeend', `<div class="tool-reasoning">${descHtml}</div>`);
            }
        }

        for (const tc of calls) {
            body.insertAdjacentHTML('beforeend', this.renderToolCallArgs(tc));
        }

        row.appendChild(summary);
        row.appendChild(body);
        this.currentTurn.body.appendChild(row);
        this.currentTurn.rowsByIter.set(iteration, row);
        this.currentTurn.stepCount++;

        row.querySelectorAll('code.language-sql').forEach(el => {
            if (typeof hljs !== 'undefined') hljs.highlightElement(el);
        });

        this.scrollToBottom();

        if (autoApproved) return Promise.resolve({ approved: true });

        // Open the row so the user can see what's being proposed.
        row.open = true;
        this._announce(`Waiting for your approval to run ${namesLabel}.`);
        body.insertAdjacentHTML('beforeend',
            '<div class="tool-approval-buttons">' +
            '<button class="approve-btn approve-yes">▶ Run</button>' +
            '<button class="approve-btn approve-no" style="background:#dc3545">✕ Cancel</button>' +
            '</div>'
        );

        return new Promise(resolve => {
            const yesBtn = row.querySelector('.approve-yes');
            const noBtn = row.querySelector('.approve-no');
            const cleanup = () => row.querySelector('.tool-approval-buttons')?.remove();

            yesBtn.addEventListener('click', () => {
                cleanup();
                resolve({ approved: true });
            });
            noBtn.addEventListener('click', () => {
                cleanup();
                resolve({ approved: false });
            });
        });
    }

    /**
     * Render the body block for one tool call (args, with SQL pretty-print
     * and redaction of credential-like keys).
     */
    renderToolCallArgs(tc) {
        let args;
        try { args = JSON.parse(tc.function.arguments); } catch { args = tc.function.arguments; }

        let argDisplay = '';
        if (typeof args === 'object' && args !== null) {
            const found = sqlArg(args, this._isRemoteTool(tc.function?.name));
            const sqlText = found?.sql ?? null;
            const sqlKey = found?.key;
            if (sqlText) {
                argDisplay += `<details class="sql-detail"><summary>SQL</summary><pre translate="no"><code translate="no" class="language-sql">${this.escapeHtml(sqlText)}</code></pre></details>`;
                const otherArgs = Object.fromEntries(
                    Object.entries(args).filter(([k]) => k !== sqlKey && !REDACTED_KEYS.includes(k))
                );
                if (Object.keys(otherArgs).length > 0) {
                    argDisplay += `<pre translate="no"><code translate="no">${this.escapeHtml(JSON.stringify(otherArgs, null, 2))}</code></pre>`;
                }
            } else {
                argDisplay = `<pre translate="no"><code translate="no">${this.escapeHtml(JSON.stringify(args, null, 2))}</code></pre>`;
            }
        } else {
            argDisplay = `<pre translate="no"><code translate="no">${this.escapeHtml(String(args))}</code></pre>`;
        }

        return `<div class="tool-call-item"><strong>${this.escapeHtml(tc.function.name)}</strong>${argDisplay}</div>`;
    }

    /**
     * Mutate the tool row created in showToolProposal: change its status
     * icon and append the result panels to the body.
     */
    /**
     * Add controls under tool results, such as a button that downloads a
     * query's rows. `fn` is called with each result as it is shown
     * ({ name, args, success, source, result, sqlQuery }) and returns an element,
     * an array of elements, or nothing. A function that throws costs its own
     * controls, not the result.
     *
     * When the turn ends with an answer, `fn` is called again for each of the
     * turn's results and what it returns goes under the answer too, where a
     * visitor sees it without opening the steps (#56). So it must return new
     * elements on each call.
     *
     * @param {(result: Object) => (Element|Element[]|null|undefined)} fn
     * @returns {() => void} removes the function again
     */
    addResultAction(fn) {
        if (typeof fn !== 'function') throw new TypeError('addResultAction takes a function');
        this._resultActions.push(fn);
        return () => { this._resultActions = this._resultActions.filter(f => f !== fn); };
    }

    /** The elements the given actions return for one result. */
    _resultActionElements(actions, result) {
        const els = [];
        for (const fn of actions) {
            try {
                const out = fn(result);
                for (const el of [].concat(out ?? [])) if (el?.nodeType === 1) els.push(el);
            } catch (err) {
                console.warn('[ChatUI] result action failed:', err);
            }
        }
        return els;
    }

    _addResultActions(list, results) {
        const actions = this._resultActions || [];
        if (!actions.length || !list) return;
        const items = list.querySelectorAll(':scope > .tool-result-item');
        results.forEach((r, i) => {
            const els = this._resultActionElements(actions, r);
            if (!els.length || !items[i]) return;
            const bar = document.createElement('div');
            bar.className = 'tool-result-actions';
            bar.append(...els);
            items[i].appendChild(bar);
        });
    }

    /**
     * Put the result actions' controls under the answer, one bar per result
     * that has any. With more than one bar, each is labelled by its
     * tool and its place in the turn ("query 2").
     */
    _addAnswerActions(answerEl, results) {
        const actions = this._resultActions || [];
        if (!actions.length || !answerEl || !results?.length) return;
        const seen = new Map();
        const sets = [];
        for (const r of results) {
            const els = this._resultActionElements(actions, r);
            if (!els.length) continue;
            const n = (seen.get(r.name) || 0) + 1;
            seen.set(r.name, n);
            sets.push({ label: `${r.name} ${n}`, els });
        }
        if (!sets.length) return;
        const wrap = document.createElement('div');
        wrap.className = 'answer-actions';
        for (const { label, els } of sets) {
            const bar = document.createElement('div');
            bar.className = 'tool-result-actions';
            if (sets.length > 1) {
                const tag = document.createElement('span');
                tag.className = 'answer-actions-label';
                tag.textContent = label;
                bar.appendChild(tag);
            }
            bar.append(...els);
            wrap.appendChild(bar);
        }
        answerEl.appendChild(wrap);
        this.scrollToBottom();
    }

    showToolResults(results, iteration) {
        this._recordResults(results, iteration);
        if (!this.currentTurn) return;
        this.currentTurn.results?.push(...results);
        const row = this.currentTurn.rowsByIter.get(iteration);
        if (!row) return;

        const anyError = results.some(r => !r.success);
        const status = anyError ? 'error' : 'done';
        const icon = anyError ? '✗' : '✓';

        row.classList.remove('running');
        row.classList.add(status);

        const statusEl = row.querySelector('.row-status');
        if (statusEl) {
            statusEl.className = `row-status ${status}`;
            statusEl.textContent = icon;
        }

        const body = row.querySelector('.agent-turn-row-body');
        if (!body) return;

        let resultsHtml = '<div class="tool-results-list">';
        for (const r of results) {
            const itemIcon = r.success ? '✓' : '✗';
            const sourceTag = r.source === 'remote' ? ' <span class="tool-tag remote">MCP</span>' : '';
            const truncated = this.truncateResult(r.result, 2000);
            resultsHtml += `<div class="tool-result-item"><strong>${itemIcon} ${this.escapeHtml(r.name)}</strong>${sourceTag}`;
            if (r.sqlQuery) {
                resultsHtml += `<details class="sql-detail"><summary>SQL</summary><pre translate="no"><code translate="no" class="language-sql">${this.escapeHtml(r.sqlQuery)}</code></pre></details>`;
            }
            resultsHtml += `<pre translate="no" class="tool-output"><code translate="no">${this.escapeHtml(truncated)}</code></pre></div>`;
        }
        resultsHtml += '</div>';
        body.insertAdjacentHTML('beforeend', resultsHtml);
        this._addResultActions(body.lastElementChild, results);

        // Highlight any new SQL blocks in the appended results
        body.querySelectorAll('code.language-sql:not(.hljs)').forEach(el => {
            if (typeof hljs !== 'undefined') hljs.highlightElement(el);
        });

        this.scrollToBottom();
    }

    /* ------------------------------------------------------------------ */
    /*  HTML export                                                        */
    /* ------------------------------------------------------------------ */

    /* ------------------------------------------------------------------ */
    /*  Session record (what the export is built from, #388)               */
    /* ------------------------------------------------------------------ */

    /**
     * The session as a structured record, accumulated alongside the DOM so
     * the export never has to read the chat panel back. Lazily created, so a
     * ChatUI built with `Object.create` (tests, the sample generator) works.
     */
    _session() {
        if (!this.session) this.session = { turns: [], pendingNotes: [] };
        return this.session;
    }

    /** The turn events attach to: the latest, unless it has closed. */
    _recordCurrent() {
        const turns = this._session().turns;
        const last = turns[turns.length - 1];
        return last && !last.closed ? last : null;
    }

    /** The model a turn starts on, by id and by the label the app shows. */
    _currentModel() {
        const id = this.agent?.selectedModel;
        if (!id) return null;
        const label = this.config?.llm_models?.find(m => m.value === id)?.label || null;
        return { id, label };
    }

    _recordMessage(role, text) {
        const session = this._session();
        if (role === 'user') {
            for (const t of session.turns) t.closed = true;
            session.turns.push({
                prompt: String(text ?? ''),
                model: this._currentModel(),
                startedAt: new Date().toISOString(),
                status: 'running',
                steps: [],
                answer: null,
                // System lines that arrived between questions ("Region drawn
                // on map") are context for this one.
                context: session.pendingNotes.splice(0),
                notes: [],
                _calls: new Map(),
            });
            return;
        }
        if (role !== 'system' && role !== 'error') return;
        const rec = this._recordCurrent();
        const note = { role, text: String(text ?? '') };
        if (rec) rec.notes.push(note);
        else session.pendingNotes.push(note);
    }

    _recordProposal(calls, iteration) {
        const rec = this._recordCurrent();
        if (rec) rec._calls.set(iteration, calls || []);
    }

    /** Pair each result with the call that produced it (the agent keeps order). */
    _recordResults(results, iteration) {
        const rec = this._recordCurrent();
        if (!rec) return;
        const calls = rec._calls.get(iteration) || [];
        (results || []).forEach((r, i) => {
            const fn = calls[i]?.function;
            let args = fn?.arguments ?? null;
            if (typeof args === 'string') {
                try { args = JSON.parse(args); } catch { /* keep the raw string */ }
            }
            rec.steps.push({
                name: r.name || fn?.name || 'unknown',
                args,
                success: r.success !== false && r.source !== 'error',
                source: r.source || null,
                result: typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? ''),
                ...(r.sqlQuery ? { sqlQuery: r.sqlQuery } : {}),
                ...(Number.isFinite(r.ms) ? { ms: r.ms } : {}),
                ...(r.server ? { server: r.server } : {}),
                ...(r.cached ? { cached: true } : {}),
                // a call the export writes as code (glen-harness#22)
                ...(r.exportCall ? { exportCall: r.exportCall } : {}),
                ...(r.sentArgs ? { sentArgs: r.sentArgs } : {}),
                ...(r.auth ? { auth: true } : {}),
            });
        });
        rec._calls.delete(iteration);
    }

    /* ------------------------------------------------------------------ */
    /*  HTML export                                                        */
    /* ------------------------------------------------------------------ */

    /**
     * Build the session report (#388) and trigger a download: one section
     * per question, the SQL the agent ran as folded code chunks with their
     * output, the model's answer as prose, the final map as the figure, and
     * the full call log as an appendix. Built from the session record, not
     * from the chat panel's DOM. The report builder loads on first use.
     *
     * @returns {Promise<void>} settles once the download has been offered
     */
    async exportHtml() {
        let report;
        try {
            report = await loadExportReport();
        } catch (err) {
            console.error('[ChatUI] Export module failed to load:', err);
            this.addMessage('error', "couldn't load the export — check your connection and try again");
            return;
        }
        // The host app's own sections first (exportSections), then the questions.
        let own = [];
        try {
            own = (await this.exportSections()) || [];
        } catch (err) {
            console.warn('[ChatUI] the app\'s sections for the export failed:', err);
        }
        const session = this._session();
        const { html, filename } = report.buildExport({ ...session, turns: [...own, ...session.turns] }, {
            config: this.config,
            exportConfig: this.exportConfig || resolveExportConfig(this.config),
            mapManager: this.mapManager,
            chartRenderer: this.chartRenderer,
            catalog: this.catalog,
            appTitle: document.title || 'GLEN',
            appUrl: window.location.href,
            version: this.appVersion() ?? report.libraryVersion(),
            extraCss: this.exportCss(),
        });
        try {
            report.downloadHtml(html, filename);
        } catch (err) {
            console.error('[ChatUI] Export failed:', err);
            this.addMessage('error',
                "couldn't generate download — your browser may not support file downloads");
        }
    }

    /**
     * Sections of the host app's own to put before the questions in the
     * export, such as a report on the subject the reader chose: turns with
     * `origin: 'app'` (export-report.js, isAppTurn). None by default; a host
     * overrides this.
     * @returns {Promise<object[]>|object[]}
     */
    exportSections() {
        return [];
    }

    /**
     * Whether the host has sections to export now, so Export is offered
     * before the chat has a question. False by default; a host that overrides
     * it calls refreshExport() when the answer changes.
     * @returns {boolean}
     */
    hasExportSections() {
        return false;
    }

    /** Offer or withhold Export again, after hasExportSections() changed. */
    refreshExport() {
        this._refreshExport?.();
    }

    /** Styles for the figures in the host's sections. None by default. */
    exportCss() {
        return '';
    }

    /* ------------------------------------------------------------------ */
    /*  Message rendering                                                  */
    /* ------------------------------------------------------------------ */

    addMessage(role, text) {
        this._recordMessage(role, text);
        const el = document.createElement('div');
        el.className = `chat-message ${role}`;
        el.textContent = text;
        this.messagesEl.appendChild(el);
        if (role !== 'user') this._announce(text);
        this.scrollToBottom();
    }

    /**
     * Tell a screen reader something, without moving focus. Called at a turn's
     * boundaries (started, waiting for approval, answered, stopped, failed)
     * and not for each step, which would talk over the reader.
     */
    _announce(text) {
        if (this.liveEl) this.liveEl.textContent = String(text ?? '');
    }

    /**
     * Append an element the host built (a table or chart a tool made) to the
     * message list. It is not part of the session record.
     * @param {HTMLElement} el
     */
    addElement(el) {
        this.messagesEl.appendChild(el);
        this.scrollToBottom();
        return el;
    }

    addMarkdown(role, md) {
        if (role === 'assistant') {
            const rec = this._recordCurrent();
            if (rec) rec.answer = rec.answer ? `${rec.answer}\n\n${md}` : md;
        }
        const el = document.createElement('div');
        el.className = `chat-message ${role}`;
        el.innerHTML = renderMarkdown(md);
        this.messagesEl.appendChild(el);

        // Highlight code blocks
        el.querySelectorAll('pre code').forEach(block => {
            if (typeof hljs !== 'undefined') hljs.highlightElement(block);
        });

        this.scrollToBottom();
        return el;
    }

    /* ------------------------------------------------------------------ */
    /*  Utilities                                                          */
    /* ------------------------------------------------------------------ */

    scrollToBottom() {
        requestAnimationFrame(() => {
            this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
        });
    }

    /**
     * Generate a fallback plain-english description from tool call arguments
     * when the model does not provide reasoning text alongside tool calls.
     * See docs/agent-loop.md for why this fallback exists and alternatives.
     */
    /**
     * Whether a tool runs on the MCP server. Unknown to the registry (or no
     * registry, as in tests) counts as remote, the more permissive reading.
     */
    _isRemoteTool(name) {
        return !this.agent?.toolRegistry?.isLocal?.(name);
    }

    describeToolCalls(calls) {
        const parts = calls.map(tc => {
            let args;
            try { args = JSON.parse(tc.function.arguments); } catch { args = {}; }
            const sql = sqlArg(args, this._isRemoteTool(tc.function?.name))?.sql;
            if (sql) return this.describeSql(sql);
            return `Will call \`${tc.function.name}\`.`;
        });
        return parts.join(' ');
    }

    /**
     * Parse a SQL string and produce a concise plain-english summary.
     * Detects tables, joins, aggregations, filtering, and grouping.
     */
    describeSql(sql) {
        const s = sql.replace(/\s+/g, ' ');

        // Extract all read_parquet paths → short two-segment names
        const tableNames = [...s.matchAll(/read_parquet\s*\(\s*['"]([^'"]+)['"]\s*\)/gi)]
            .map(m => m[1].split('/').filter(p => p && !p.includes('*')).slice(-2).join('/'));
        const uniqueTables = [...new Set(tableNames)];

        // Detect operation types
        const hasAgg   = /\b(SUM|AVG|COUNT|MIN|MAX)\s*\(/i.test(s);
        const hasJoin  = /\bJOIN\b/i.test(s);
        const hasWhere = /\bWHERE\b/i.test(s);
        const hasGroup = /\bGROUP\s+BY\b/i.test(s);
        const hasOrder = /\bORDER\s+BY\b/i.test(s);
        const hasLimit = /\bLIMIT\s+\d+/i.test(s);

        // Build description
        let action = hasAgg ? 'Computing aggregates' : 'Querying data';

        let tableDesc = '';
        if (uniqueTables.length === 1) {
            tableDesc = ` from \`${uniqueTables[0]}\``;
        } else if (uniqueTables.length === 2) {
            tableDesc = ` joining \`${uniqueTables[0]}\` with \`${uniqueTables[1]}\``;
        } else if (uniqueTables.length > 2) {
            tableDesc = ` across ${uniqueTables.length} datasets`;
        }

        const qualifiers = [];
        if (hasWhere) qualifiers.push('filtered by conditions');
        if (hasGroup) qualifiers.push('grouped by category');
        if (hasOrder && hasLimit) qualifiers.push('returning top results');

        let desc = action + tableDesc;
        if (qualifiers.length > 0) desc += ', ' + qualifiers.join(', ');
        return desc + '.';
    }

    escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    truncateResult(str, maxLen) {
        if (!str || str.length <= maxLen) return str;
        return str.substring(0, maxLen) + '\n... (truncated)';
    }
}
