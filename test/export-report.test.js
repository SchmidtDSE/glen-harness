// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
    buildReportHtml, classifyStep, stepSql, isFailedStep, libraryVersion,
    sessionModels, chartIdOf, GLEN_PROJECT_URL,
    sessionQueries, buildScript, buildQmd, buildIpynb, buildSessionFiles, wrapQuery, SPEED_NOTE,
    datasetCitation, sessionDatasets, withChartQueries, isAppTurn, buildExport,
} from '../ui/export-report.js';
import { ChatUI, resolveExportConfig } from '../ui/chat-ui.js';

/** #388 — the session report: what goes in the body, what is left to the log. */

const Q = "SELECT count(*) AS n FROM read_parquet('s3://public-x/hex/h0=*/data_0.parquet')";
const step = (over) => ({ success: true, source: 'remote', result: '', args: {}, ...over });
const query = (sql = Q, result = '| n |\n|---|\n| 3 |') =>
    step({ name: 'query', args: { sql_query: sql }, sqlQuery: sql, result });

function report(turns, opts = {}) {
    const html = buildReportHtml({ turns }, { exportedAt: new Date('2026-10-01T20:00:00Z'), ...opts });
    const doc = document.implementation.createHTMLDocument('r');
    doc.documentElement.innerHTML = html.replace(/^[\s\S]*?<html[^>]*>/i, '').replace(/<\/html>[\s\S]*$/i, '');
    return { html, doc };
}

const turn = (over) => ({
    prompt: 'q', model: { id: 'z-ai/glm-5.2', label: 'GLM-5.2' },
    startedAt: '2026-10-01T19:00:00Z', status: 'done', steps: [], answer: null, notes: [], ...over,
});

describe('classifyStep', () => {
    it('makes a chunk of anything that carried SQL', () => {
        expect(classifyStep(query())).toBe('chunk');
        expect(classifyStep(step({ name: 'register_hex_tiles', args: { sql_query: Q } }))).toBe('chunk');
        expect(classifyStep(step({ name: 'render_chart', source: 'local', args: { sql: Q } }))).toBe('chunk');
    });

    it('treats lookups as consulted, even when they run locally', () => {
        expect(classifyStep(step({ name: 'get_schema', source: 'local', args: { dataset_id: 'x' } }))).toBe('consult');
        expect(classifyStep(step({ name: 'get_hex_tile_status', args: { hash: 'h' } }))).toBe('consult');
    });

    it('treats other local tools as map actions', () => {
        expect(classifyStep(step({ name: 'set_legend', source: 'local' }))).toBe('map');
    });

    it('reads the `sql` alias on a remote query, so it is a chunk and not a lookup', () => {
        // A real ca-30x30 session (v3.34.0): the model passed {sql: …}, the
        // registry left sqlQuery unset, and the query landed in "Consulted".
        const s = step({ name: 'query', args: { sql: Q }, result: '| n |\n|---|\n| 3 |' });
        expect(stepSql(s)).toBe(Q);
        expect(classifyStep(s)).toBe('chunk');
        const { doc } = report([turn({ steps: [s] })], { basename: 'b' });
        expect(doc.querySelectorAll('main .chunk').length).toBe(1);
        expect(doc.querySelectorAll('.export-download-controls button').length).toBe(4);
    });

    it("does not mistake geocode's place-name `query` for SQL", () => {
        const s = step({ name: 'geocode', source: 'local', args: { query: 'Yosemite' } });
        expect(stepSql(s)).toBe(null);
        expect(classifyStep(s)).toBe('map');
    });

    it('sets failures aside, including a success:false envelope the registry let through', () => {
        expect(classifyStep(query(Q, 'Error: Binder Error'))).toBe('failed');
        // The MCP server's spelling (seen in the 2026-10-01 TPL session).
        expect(classifyStep(query(Q, 'SQL Error: Binder Error: Ambiguous reference to column name "h8"'))).toBe('failed');
        expect(isFailedStep(step({ name: 'set_legend', source: 'local', result: '{"success": false}' }))).toBe(true);
        expect(classifyStep(step({ name: 'query', source: 'error', result: 'x' }))).toBe('failed');
    });
});

describe('libraryVersion', () => {
    it('reads the pin off a jsDelivr URL', () => {
        expect(libraryVersion('https://cdn.jsdelivr.net/gh/boettiger-lab/geo-agent@v3.28.0/app/export-report.js')).toBe('v3.28.0');
        expect(libraryVersion('https://cdn.jsdelivr.net/gh/boettiger-lab/geo-agent@0284371e/app/x.js')).toBe('0284371e');
        expect(libraryVersion('https://cdn.jsdelivr.net/gh/SchmidtDSE/glen-harness@v0.1.0/ui/export-report.js')).toBe('v0.1.0');
        expect(libraryVersion('https://cdn.jsdelivr.net/gh/boettiger-lab/geo-agent@v3.37.0/app/vendor/glen-harness/ui/export-report.js')).toBe('v3.37.0');
    });
    it('is null for a local or preview build', () => {
        expect(libraryVersion('http://localhost:8000/app/export-report.js')).toBe(null);
    });
});

describe('buildReportHtml', () => {
    it('gives each question a section and a contents entry', () => {
        const { doc } = report([turn({ prompt: 'first?' }), turn({ prompt: 'second?' })]);
        expect([...doc.querySelectorAll('.report-section h2')].map(h => h.textContent))
            .toEqual(['1. first?', '2. second?']);
        expect(doc.querySelectorAll('.report-toc li a[href^="#q-"]').length).toBe(2);
    });

    it('shows each query once, as a chunk with its output table', () => {
        const { doc } = report([turn({ steps: [query()] })]);
        expect(doc.querySelectorAll('main .chunk').length).toBe(1);
        expect(doc.querySelectorAll('main .code-variant[data-lang="sql"]').length).toBe(1);
        expect(doc.querySelector('main .code-variant[data-lang="sql"]').textContent).toBe(Q);
    });

    it('marks the SQL chunks and their output translate="no" (#48)', () => {
        const { doc } = report([turn({ steps: [query()] })]);
        // the SQL itself
        const blocks = doc.querySelectorAll('main .chunk .code-variant, main .chunk .code-variant code');
        expect(blocks.length).toBeGreaterThan(0);
        for (const b of blocks) expect(b.getAttribute('translate')).toBe('no');
        // its output: the data stays as stored, whichever way it is rendered
        const out = doc.querySelector('main .chunk .chunk-output');
        expect(out.matches('[translate="no"]') || out.firstElementChild?.matches('[translate="no"]')).toBe(true);
    });

    it('caps a long output table and says so', () => {
        const rows = Array.from({ length: 30 }, (_, i) => `| ${i} |`).join('\n');
        const { html } = report([turn({ steps: [query(Q, `| n |\n|---|\n${rows}`)] })]);
        expect(html).toContain('Showing the first 20 of 30 rows.');
        // the table keeps its values; the note still translates (#48)
        const doc = new DOMParser().parseFromString(html, 'text/html');
        expect(doc.querySelector('main .chunk-output > [translate="no"]').textContent).toContain('19');
        expect(doc.querySelector('main .chunk-more').closest('[translate="no"]')).toBeNull();
    });

    it('names consulted schemas in one line instead of dumping them', () => {
        const { doc } = report([turn({ steps: [
            step({ name: 'get_schema', source: 'local', args: { dataset_id: 'mobi' }, result: 'LONG SCHEMA TEXT' }),
            step({ name: 'get_schema', source: 'local', args: { dataset_id: 'carbon' }, result: 'LONG SCHEMA TEXT' }),
            query(),
        ] })]);
        const line = doc.querySelector('.report-consulted').textContent;
        expect(line).toContain('mobi');
        expect(line).toContain('carbon');
        expect(doc.querySelector('main').textContent).not.toContain('LONG SCHEMA TEXT');
        // …but the appendix keeps them whole.
        expect(doc.querySelector('#session-log').textContent).toContain('LONG SCHEMA TEXT');
    });

    it('notes map actions in a line, in order with the chunks', () => {
        const { doc } = report([turn({ steps: [
            query(),
            step({ name: 'add_hex_tile_layer', source: 'local', args: { display_name: 'Top 30%' } }),
        ] })]);
        const kids = [...doc.querySelector('.report-section').children].map(e => e.className);
        expect(kids.indexOf('chunk')).toBeLessThan(kids.indexOf('report-map-step'));
        expect(doc.querySelector('.report-map-step').textContent).toContain('Top 30%');
    });

    it('omits failed attempts from the body, says how many, and keeps them in the log', () => {
        const bad = "SELECT nope FROM read_parquet('s3://x')";
        const { doc } = report([turn({ steps: [query(bad, 'Error: Binder Error: nope'), query()] })]);
        expect(doc.querySelectorAll('main .chunk').length).toBe(1);
        expect(doc.querySelector('.report-meta').textContent).toContain('1 failed or retried');
        expect(doc.querySelector('main').textContent).not.toContain('nope');
        expect(doc.querySelector('#session-log-1 .log-call.failed').textContent).toContain('Binder Error');
    });

    it('puts the chronology first: chunks, then the answer', () => {
        const { doc } = report([turn({ steps: [query()], answer: 'The answer.' })]);
        const kids = [...doc.querySelector('.report-section').children].map(e => e.className);
        expect(kids.indexOf('chunk')).toBeLessThan(kids.indexOf('report-prose'));
    });

    it('discloses GLEN, the model and the date', () => {
        const { doc } = report([turn({})]);
        const d = doc.querySelector('.report-disclosure');
        expect(d.querySelector('a').getAttribute('href')).toBe(GLEN_PROJECT_URL);
        expect(d.textContent).toContain('GLM-5.2');
        expect(d.textContent).toContain('z-ai/glm-5.2');
        expect(d.textContent).toContain('October 1, 2026');
        expect(d.textContent).toContain('written by the model');
    });

    it('links the disclosure wherever the app points it', () => {
        const { doc } = report([turn({})], { projectUrl: 'https://glen.example.org/' });
        expect(doc.querySelector('.report-disclosure a').getAttribute('href')).toBe('https://glen.example.org/');
    });

    it('names every model a session used, and each section its own', () => {
        const { doc } = report([
            turn({ prompt: 'a' }),
            turn({ prompt: 'b', model: { id: 'qwen3', label: 'NRP Qwen3' } }),
        ]);
        const d = doc.querySelector('.report-disclosure').textContent;
        expect(d).toContain('GLM-5.2');
        expect(d).toContain('NRP Qwen3');
        const metas = [...doc.querySelectorAll('.report-section')].map(s => s.querySelector('.report-meta')?.textContent || '');
        expect(metas[0]).toContain('glm-5.2');
        expect(metas[1]).toContain('qwen3');
    });

    it('does not claim a model it never recorded', () => {
        const { doc } = report([turn({ model: null })]);
        expect(doc.querySelector('.report-disclosure').textContent).toContain('an unrecorded model');
    });

    it('carries the GLEN version when known', () => {
        expect(report([turn({})], { version: 'v3.29.0' }).html).toContain('GLEN <code translate="no">v3.29.0</code>');
        expect(report([turn({})]).html).toContain('a development build of GLEN');
    });

    it('says when a question was cancelled', () => {
        const { doc } = report([turn({ status: 'cancelled' })]);
        expect(doc.querySelector('.report-section').textContent).toContain('cancelled');
    });

    it('scrubs credentials from prompts, SQL, results and the log', () => {
        const leak = "CREATE SECRET s (KEY_ID 'AKIA123', SECRET 'shh')";
        const { html } = report([turn({ prompt: `use ${leak}`, steps: [query(leak, leak)] })]);
        expect(html).not.toContain('AKIA123');
        expect(html).not.toContain("'shh'");
    });
});

describe('render_chart in the report', () => {
    const SVG = '<svg class="plot"><text>Brazil</text></svg>';
    const chart = (over = {}) => step({
        name: 'render_chart', source: 'local',
        args: { chart_type: 'bar', title: 'Protected share', x: 'country', y: 'pct',
                data: [{ country: 'Brazil', pct: 31 }, { country: 'Peru', pct: 22 }] },
        result: JSON.stringify({ success: true, chart_id: 'chart-1', points: 2 }),
        ...over,
    });

    it('reads the chart_id off a successful result only', () => {
        expect(chartIdOf(chart())).toBe('chart-1');
        expect(chartIdOf(chart({ result: '{"success": false, "error": "no rows"}' }))).toBe(null);
        expect(chartIdOf(query())).toBe(null);
    });

    it('is a chunk even with inline data, so the figure sits in the run order', () => {
        expect(classifyStep(chart())).toBe('chunk');
    });

    it('shows the figure, captioned, beneath its chunk', () => {
        const { doc } = report([turn({ steps: [chart()] })], { figures: new Map([['chart-1', SVG]]) });
        const fig = doc.querySelector('main .chunk figure.chunk-figure');
        expect(fig.querySelector('svg.plot')).not.toBe(null);
        expect(fig.querySelector('figcaption').textContent).toContain('Protected share');
    });

    it('says when the rows came inline, since there is no query to re-run', () => {
        const { doc } = report([turn({ steps: [chart()] })], { figures: new Map([['chart-1', SVG]]) });
        expect(doc.querySelector('main .chunk details.chunk-code')).toBe(null);
        expect(doc.querySelector('figcaption').textContent).toContain('2 rows the model passed inline');
    });

    it('gives a SQL chart its code chunk too', () => {
        const s = chart({ args: { chart_type: 'bar', x: 'c', y: 'n', sql: Q } });
        const { doc } = report([turn({ steps: [s] })], { figures: new Map([['chart-1', SVG]]) });
        expect(doc.querySelector('main .chunk .code-variant[data-lang="sql"]').textContent).toBe(Q);
        expect(doc.querySelector('figcaption').textContent).not.toContain('inline');
    });

    it('falls back to a note when the figure could not be drawn', () => {
        const { doc } = report([turn({ steps: [chart()] })]);
        expect(doc.querySelector('main figure')).toBe(null);
        expect(doc.querySelector('main .chunk-effect').textContent).toContain('could not be carried');
    });

    describe('a chart that follows the settings', () => {
        const TEMPLATE = "SELECT y, sum(a) AS n FROM t WHERE y BETWEEN {{Y_MIN}} AND {{Y_MAX}} GROUP BY y";
        const FILLED = "SELECT y, sum(a) AS n FROM t WHERE y BETWEEN 2010 AND 2020 GROUP BY y";
        const live = () => chart({ args: { chart_type: 'bar', x: 'y', y: 'n', sql: TEMPLATE } });
        const lookup = (id) => (id === 'chart-1' ? { sql: FILLED, title: 'Loss in km²', settings: [{ label: 'Years', value: '2010 – 2020' }, { label: 'Unit', value: 'km²' }] } : null);

        it('carries its query at the settings shown, on a copy of the record', () => {
            const record = { turns: [turn({ steps: [live(), query()] })] };
            const out = withChartQueries(record, lookup);
            expect(stepSql(out.turns[0].steps[0])).toBe(FILLED);
            expect(out.turns[0].steps[0].exportSettings).toEqual([{ label: 'Years', value: '2010 – 2020' }, { label: 'Unit', value: 'km²' }]);
            expect(out.turns[0].steps[1]).toBe(record.turns[0].steps[1]);
            expect(stepSql(record.turns[0].steps[0])).toBe(TEMPLATE);
        });

        it('shows that query as the code, says which settings the figure shows, and runs it in the scripts', () => {
            const record = withChartQueries({ turns: [turn({ steps: [live()] })] }, lookup);
            const { doc } = report(record.turns, { figures: new Map([['chart-1', SVG]]) });
            expect(doc.querySelector('main .chunk .code-variant[data-lang="sql"]').textContent).toBe(FILLED);
            const caption = doc.querySelector('figcaption').textContent;
            expect(caption).toContain('Shown at Years: 2010 – 2020; Unit: km²');
            expect(caption.startsWith('Loss in km².')).toBe(true);
            expect(caption).toContain('re-ran when these settings changed');
            expect(buildScript(record, 'r')).toContain('BETWEEN 2010 AND 2020');
            expect(buildScript(record, 'r')).not.toContain('{{');
        });

        it('leaves a chart alone when the lookup does not know it, or fails', () => {
            const record = { turns: [turn({ steps: [live()] })] };
            expect(stepSql(withChartQueries(record, () => null).turns[0].steps[0])).toBe(TEMPLATE);
            expect(stepSql(withChartQueries(record, () => { throw new Error('x'); }).turns[0].steps[0])).toBe(TEMPLATE);
            expect(withChartQueries(record, undefined)).toBe(record);
        });
    });

    it('leaves a failed chart to the log', () => {
        const { doc } = report([turn({ steps: [chart({ result: '{"success": false, "error": "no rows"}' })] })]);
        expect(doc.querySelector('main .chunk')).toBe(null);
        expect(doc.querySelector('.report-meta').textContent).toContain('1 failed');
    });
});

describe('ChatUI export: charts', () => {
    it('asks the chart renderer for each chart the session drew', async () => {
        let captured = '';
        const RealBlob = globalThis.Blob, realUrl = globalThis.URL;
        const realClick = window.HTMLAnchorElement.prototype.click;
        globalThis.Blob = class { constructor(parts) { captured = parts.join(''); } };
        globalThis.URL = { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} };
        window.HTMLAnchorElement.prototype.click = () => {};
        try {
            const ui = Object.create(ChatUI.prototype);
            ui.config = {};
            ui.exportConfig = resolveExportConfig({});
            ui.messagesEl = document.createElement('div');
            ui.agent = { selectedModel: 'm' };
            const asked = [];
            ui.chartRenderer = { exportFigure: (id) => { asked.push(id); return '<svg id="drawn"></svg>'; } };
            ui.addMessage('user', 'chart it');
            ui.startTurn();
            ui.showToolProposal([{ id: 'a', type: 'function', function: { name: 'render_chart', arguments: '{"chart_type":"bar","x":"a","y":"b","data":[]}' } }], null, 1, true);
            ui.showToolResults([{ name: 'render_chart', success: true, source: 'local', result: '{"success":true,"chart_id":"chart-7"}' }], 1);
            ui.endTurn('done');
            await ui.exportHtml();
            expect(asked).toEqual(['chart-7']);
            expect(captured).toContain('<svg id="drawn"></svg>');
        } finally {
            globalThis.Blob = RealBlob;
            globalThis.URL = realUrl;
            window.HTMLAnchorElement.prototype.click = realClick;
        }
    });

    it('takes a live chart\'s query at the shown settings from the renderer', async () => {
        let captured = '';
        const RealBlob = globalThis.Blob, realUrl = globalThis.URL;
        const realClick = window.HTMLAnchorElement.prototype.click;
        globalThis.Blob = class { constructor(parts) { captured = parts.join(''); } };
        globalThis.URL = { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} };
        window.HTMLAnchorElement.prototype.click = () => {};
        try {
            const ui = Object.create(ChatUI.prototype);
            ui.config = {};
            ui.exportConfig = resolveExportConfig({});
            ui.messagesEl = document.createElement('div');
            ui.agent = { selectedModel: 'm' };
            ui.chartRenderer = {
                exportFigure: () => '<svg id="drawn"></svg>',
                exportQuery: (id) => (id === 'chart-7' ? { sql: 'SELECT 2020 AS year_shown', settings: [{ label: 'Year', value: '2020' }] } : null),
            };
            ui.addMessage('user', 'chart it');
            ui.startTurn();
            ui.showToolProposal([{ id: 'a', type: 'function', function: { name: 'render_chart', arguments: '{"chart_type":"bar","x":"a","y":"b","sql":"SELECT {{YEAR}} AS year_shown"}' } }], null, 1, true);
            ui.showToolResults([{ name: 'render_chart', success: true, source: 'local', result: '{"success":true,"chart_id":"chart-7"}' }], 1);
            ui.endTurn('done');
            await ui.exportHtml();
            expect(captured).toContain('SELECT 2020 AS year_shown');
            expect(captured).toContain('Shown at Year: 2020');
            expect(ui._session().turns[0].steps[0].exportSql).toBeUndefined();
        } finally {
            globalThis.Blob = RealBlob;
            globalThis.URL = realUrl;
            window.HTMLAnchorElement.prototype.click = realClick;
        }
    });
});

describe('sessionModels', () => {
    it('lists distinct models in order of first use', () => {
        const a = { id: 'a' }, b = { id: 'b' };
        expect(sessionModels({ turns: [{ model: a }, { model: b }, { model: a }, { model: null }] }))
            .toEqual([a, b]);
    });
});

describe('ChatUI session record', () => {
    function makeUI(model = 'z-ai/glm-5.2') {
        const ui = Object.create(ChatUI.prototype);
        ui.config = { llm_models: [{ value: 'z-ai/glm-5.2', label: 'GLM-5.2' }, { value: 'qwen3', label: 'NRP Qwen3' }] };
        ui.exportConfig = resolveExportConfig(ui.config);
        ui.messagesEl = document.createElement('div');
        ui.agent = { selectedModel: model };
        return ui;
    }
    const call = (name, args) => ({ id: 'x', type: 'function', function: { name, arguments: JSON.stringify(args) } });

    it('pairs each result with the call that produced it', () => {
        const ui = makeUI();
        ui.addMessage('user', 'q');
        ui.startTurn();
        ui.showToolProposal([call('get_schema', { dataset_id: 'a' }), call('query', { sql_query: Q })], null, 1, true);
        ui.showToolResults([
            { name: 'get_schema', success: true, source: 'local', result: 'schema' },
            { name: 'query', success: true, source: 'remote', sqlQuery: Q, result: 'rows' },
        ], 1);
        ui.endTurn('done');
        ui.addMarkdown('assistant', 'done.');
        const [t] = ui.session.turns;
        expect(t.steps.map(s => [s.name, s.args])).toEqual([['get_schema', { dataset_id: 'a' }], ['query', { sql_query: Q }]]);
        expect(t.answer).toBe('done.');
        expect(t.status).toBe('done');
    });

    it('records the model each turn started on, so a mid-session switch shows', () => {
        const ui = makeUI();
        ui.addMessage('user', 'one');
        ui.agent.selectedModel = 'qwen3';
        ui.addMessage('user', 'two');
        expect(ui.session.turns.map(t => t.model)).toEqual([
            { id: 'z-ai/glm-5.2', label: 'GLM-5.2' },
            { id: 'qwen3', label: 'NRP Qwen3' },
        ]);
    });

    it('carries a system line from between questions into the next one', () => {
        const ui = makeUI();
        ui.addMessage('user', 'one');
        ui.session.turns[0].closed = true;          // handleSend's finally
        ui.addMessage('system', 'Region drawn on map.');
        ui.addMessage('user', 'two');
        expect(ui.session.turns[1].context).toEqual([{ role: 'system', text: 'Region drawn on map.' }]);
        expect(ui.session.turns[0].notes).toEqual([]);
    });

    it('keeps an error with the question it ended', () => {
        const ui = makeUI();
        ui.addMessage('user', 'one');
        ui.startTurn();
        ui.endTurn('error');
        ui.addMessage('error', 'LLM timeout');
        expect(ui.session.turns[0].notes).toEqual([{ role: 'error', text: 'LLM timeout' }]);
        expect(ui.session.turns[0].status).toBe('error');
    });
});

describe('the session as a file to run', () => {
    const HEX = "SELECT h8 FROM read_parquet('s3://public-x/hex/h0=*/data_0.parquet')";
    const session = { turns: [
        turn({ prompt: 'how many?\nper hex', steps: [
            step({ name: 'get_schema', source: 'local', args: { dataset_id: 'x' } }),
            query("SELECT nope FROM t", 'Error: Binder Error'),
            query(),
        ], answer: 'There are **3**.' }),
        turn({ prompt: 'map it', steps: [step({ name: 'register_hex_tiles', args: { sql_query: HEX } })] }),
        turn({ prompt: 'thanks' }),
    ] };

    it('keeps the queries that ran, numbered across the session, and drops failures and lookups', () => {
        const turns = sessionQueries(session);
        expect(turns.map(t => t.queries.map(q => [q.n, q.tool])))
            .toEqual([[[1, 'query']], [[2, 'register_hex_tiles']], []]);
        expect(turns[0].queries[0].sql).toBe(Q);
    });

    it('writes an R script: disclosure, setup, one outline section per question', () => {
        const r = buildScript(session, 'r', { appTitle: 'App' });
        expect(r).toMatch(/^# App - analysis session, October 1, 2026\n/);
        expect(r).toContain(`# ${SPEED_NOTE}`);
        expect(r).toContain('library(duckdb)');
        // The prompt's newline must not escape the comment.
        expect(r).toContain('# ---- 1. how many? per hex ----');
        expect(r).toContain(wrapQuery(Q, 'r', 'df1'));
        expect(r).toContain('print(head(df1, 20))');
        expect(r).toContain('# In the app, this query was drawn on the map as hex tiles.\ndf2 <- ');
        expect(r).toContain('# ---- 3. thanks ----\n# No queries ran for this question.');
        expect(r).not.toContain('nope');
    });

    it('writes a Python script with editor cell markers', () => {
        const py = buildScript(session, 'python', {});
        expect(py).toContain('import duckdb');
        expect(py).toContain('# %% 1. how many? per hex');
        expect(py).toContain(`${wrapQuery(Q, 'python', 'df1')}\nprint(df1)`);
    });

    it('writes a Quarto document with the answers as prose', () => {
        const qmd = buildQmd(session, { appTitle: 'Say "hi"' });
        expect(qmd).toMatch(/^---\ntitle: "Say \\"hi\\" - analysis session, October 1, 2026"\nformat: html\n---/);
        expect(qmd).toContain('::: {.callout-note}');
        expect(qmd).toContain(SPEED_NOTE);
        expect(qmd).toContain('```{r}\n#| label: setup\n');
        expect(qmd).toContain('## 1. how many? per hex');
        expect(qmd).toContain(`\`\`\`{r}\n${wrapQuery(Q, 'r', 'df1')}\nhead(df1, 20)\n\`\`\``);
        expect(qmd).toContain('There are **3**.');
    });

    it('writes a valid nbformat 4.5 notebook with Python cells', () => {
        const nb = JSON.parse(buildIpynb(session, {}));
        expect(nb.nbformat).toBe(4);
        expect(nb.nbformat_minor).toBe(5);
        expect(nb.metadata.kernelspec.name).toBe('python3');
        const ids = nb.cells.map(c => c.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const c of nb.cells.filter(c => c.cell_type === 'code')) {
            expect(c.outputs).toEqual([]);
            expect(c.execution_count).toBe(null);
        }
        const code = nb.cells.filter(c => c.cell_type === 'code').map(c => c.source);
        expect(code[0]).toContain('import duckdb');
        expect(code[1]).toBe(`${wrapQuery(Q, 'python', 'df1')}\ndf1`);
        expect(nb.cells[0].source).toContain(SPEED_NOTE);
        expect(nb.cells.map(c => c.source)).toContain('There are **3**.');
    });

    it('scrubs credentials from every form', () => {
        const leaky = { turns: [turn({ steps: [query(
            "SELECT 1 FROM read_parquet('https://b.s3.amazonaws.com/k?X-Amz-Signature=deadbeef1234')")] })] };
        for (const f of buildSessionFiles(leaky)) expect(f.text).not.toContain('deadbeef1234');
    });

    it('names the files after the report', () => {
        expect(buildSessionFiles(session, { basename: 'glen-session-x' }).map(f => f.filename))
            .toEqual(['glen-session-x.R', 'glen-session-x.py', 'glen-session-x.qmd', 'glen-session-x.ipynb']);
    });
});

describe('the report: downloads and the speed note', () => {
    it('offers each file, embedded, when the session ran a query', () => {
        const { html, doc } = report([turn({ steps: [query()] })], { basename: 'b' });
        expect([...doc.querySelectorAll('.export-download-controls button')].map(b => b.dataset.download))
            .toEqual(['b.R', 'b.py', 'b.qmd', 'b.ipynb']);
        const files = JSON.parse(doc.getElementById('export-session-files').textContent);
        expect(files['b.R'].text).toContain(wrapQuery(Q, 'r', 'df1'));
        expect(html).toContain("getElementById('export-session-files')");
    });

    it('cannot be broken out of by a query that closes a script tag', () => {
        const sql = "SELECT '</script><img src=x onerror=alert(1)>' AS s";
        const { html, doc } = report([turn({ steps: [query(sql)] })]);
        const block = /<script type="application\/json" id="export-session-files">([\s\S]*?)<\/script>/.exec(html)[1];
        expect(block).not.toContain('<');
        const files = JSON.parse(doc.getElementById('export-session-files').textContent);
        expect(Object.values(files)[0].text).toContain(sql);
    });

    it('offers nothing to download when no query ran', () => {
        const { doc } = report([turn({})]);
        expect(doc.querySelector('.export-download-controls')).toBe(null);
        expect(doc.getElementById('export-session-files')).toBe(null);
        expect(doc.querySelector('.export-print-btn')).not.toBe(null);
    });

    it('says the queries ran on fast servers, and links them', () => {
        const { doc } = report([turn({})], { projectUrl: 'https://glen.example.org/' });
        const speed = doc.querySelector('.report-disclosure-speed');
        expect(speed.textContent).toMatch(/high-speed servers/);
        expect(speed.textContent).toMatch(/personal computer/);
        expect(speed.querySelector('a').getAttribute('href')).toBe('https://glen.example.org/');
    });
});

describe('data sources', () => {
    const stac = (id, assets, over = {}) => ({
        id, title: `${id} title`, license: 'CC-BY-4.0',
        providers: [{ name: `${id} lab`, roles: ['producer'] }, { name: 'Boettiger Lab', roles: ['host'] }],
        links: [{ rel: 'self', href: `https://stac.example/${id}.json` }],
        assets: Object.fromEntries(assets.map((href, i) => [`a${i}`, { href, type: 'application/vnd.apache.parquet' }])),
        ...over,
    });
    const entry = (c) => ({ id: c.id, _rawStac: c });
    const H = 'https://s3-west.nrp-nautilus.io';
    const mobi = stac('mobi', [`${H}/public-mobi/richness/hex/h0=*/data_0.parquet`], {
        'sci:citation': 'Hamilton, H. et al. (2022). Ecological Applications. https://doi.org/10.1002/eap.2534',
        'sci:doi': '10.1002/eap.2534',
    });
    const nlcd = stac('nlcd', [`${H}/public-land-cover/nlcd/hex-fractions/year=*/h0=*/data_0.parquet`]);
    // A parent that lists its child's asset, as catalog containers do.
    // Its asset is a shorter prefix of the child's path; the child must win.
    const parent = stac('land-cover', [`${H}/public-land-cover/nlcd/`]);
    const carbon = stac('carbon', [`${H}/public-carbon/hex/h0=*/data_0.parquet`], {
        links: [{ rel: 'self', href: 'https://stac.example/carbon.json' },
                { rel: 'cite-as', href: 'https://doi.org/10.1038/s41893-021-00803-6' },
                { rel: 'about', href: 'https://example.org/carbon' }],
    });
    const entries = [mobi, nlcd, parent, carbon].map(entry);
    const q = (sql, result = '| n |\n|---|\n| 1 |') => query(sql, result);

    it('takes the citation, DOI, license, producers and STAC link from the record', () => {
        const d = datasetCitation(mobi);
        expect(d).toMatchObject({ title: 'mobi title', license: 'CC-BY-4.0', producers: ['mobi lab'],
            stacUrl: 'https://stac.example/mobi.json', doiUrl: 'https://doi.org/10.1002/eap.2534' });
        expect(d.citation).toMatch(/^Hamilton/);
        expect(datasetCitation(carbon)).toMatchObject({ citation: null,
            doiUrl: 'https://doi.org/10.1038/s41893-021-00803-6', aboutUrl: 'https://example.org/carbon' });
        expect(datasetCitation({ id: 'bare', links: [] }, 'https://x/bare.json'))
            .toMatchObject({ title: 'bare', stacUrl: 'https://x/bare.json', doiUrl: null, producers: [] });
    });

    it('finds what the queries read, in order, through globs, and cites the child over its parent', () => {
        const ds = sessionDatasets({ turns: [
            turn({ steps: [q("SELECT * FROM read_parquet('s3://public-land-cover/nlcd/hex-fractions/year=2024/h0=*/data_0.parquet')")] }),
            turn({ steps: [q(`SELECT * FROM read_parquet('s3://public-mobi/richness/hex/**') m JOIN '${H}/public-carbon/hex/h0=3/data_0.parquet' c USING (h8)`)] }),
        ] }, entries);
        expect(ds.map(d => d.id)).toEqual(['nlcd', 'mobi', 'carbon']);
        expect(ds.every(d => d.queried && !d.mapped)).toBe(true);
    });

    it('ignores failed queries, and adds datasets shown on the map', () => {
        const ds = sessionDatasets({ turns: [turn({ steps: [
            q("SELECT * FROM read_parquet('s3://public-mobi/richness/hex/**')", 'SQL Error: nope'),
        ] })] }, entries, ['carbon', 'not-in-catalog']);
        expect(ds.map(d => [d.id, d.queried, d.mapped])).toEqual([['carbon', false, true]]);
    });

    it('renders a Data sources section with a contents entry', () => {
        const ds = sessionDatasets({ turns: [turn({ steps: [q("SELECT 1 FROM 's3://public-mobi/richness/hex/**'")] })] },
            [entry({ ...mobi, title: 'Mobi <b>' }), entry(carbon)], ['carbon']);
        const { doc } = report([turn({ prompt: 'a' }), turn({ prompt: 'b' })], { datasets: ds });
        const items = [...doc.querySelectorAll('#data-sources li')];
        expect(items.length).toBe(2);
        expect(items[0].querySelector('.ds-title').textContent).toContain('Mobi <b>');
        // The DOI is already in the citation, so it is not repeated.
        expect(items[0].querySelector('.ds-citation').textContent.match(/10\.1002\/eap\.2534/g).length).toBe(1);
        expect(items[0].querySelector('a[href="https://stac.example/mobi.json"]')).not.toBe(null);
        // …and the DOI inside the citation text is a link, without its trailing punctuation.
        expect(items[0].querySelector('.ds-citation a').getAttribute('href')).toBe('https://doi.org/10.1002/eap.2534');
        expect(items[1].querySelector('.ds-citation').textContent).toContain('Cite as https://doi.org/10.1038/s41893-021-00803-6');
        expect(items[1].querySelector('.ds-meta').textContent).toContain('mapped in this session');
        expect(doc.querySelector('.report-toc a[href="#data-sources"]')).not.toBe(null);
    });

    it('leaves the section out when nothing was cited', () => {
        const { doc } = report([turn({ prompt: 'a' }), turn({ prompt: 'b' })]);
        expect(doc.getElementById('data-sources')).toBe(null);
        expect(doc.querySelector('.report-toc a[href="#data-sources"]')).toBe(null);
    });

    it('carries the citations into every downloaded file', () => {
        const record = { turns: [turn({ steps: [query()] })] };
        const datasets = [{ ...datasetCitation(carbon), queried: true, mapped: false }];
        for (const f of buildSessionFiles(record, { datasets })) {
            expect(f.text).toContain('Data sources');
            expect(f.text).toContain('https://doi.org/10.1038/s41893-021-00803-6');
            expect(f.text).toContain('https://stac.example/carbon.json');
        }
        expect(buildScript(record, 'r', { datasets })).toContain('# ---- Data sources ----');
    });
});


/** A host app's own sections, ahead of the questions (glen v5's report). */
describe('the app\'s own sections', () => {
    const appTurn = (over) => ({
        origin: 'app', prompt: 'Sargasso Sea: Protection', startedAt: '2026-10-01T19:30:00Z',
        intro: '<p class="blurb">How much is under existing measures.</p>',
        figure: '<div class="report-numbers"><span class="report-number">42</span></div>',
        steps: [query("SELECT * FROM (SELECT * FROM read_parquet('s3://public-x/hex/h0=*/data_0.parquet')) WHERE id = 'WC_13'")],
        ...over,
    });

    it('renders its heading, intro, figure and queries, and credits no model', () => {
        const { doc } = report([appTurn(), appTurn({ prompt: 'Sargasso Sea: Pressures' })]);
        const sec = doc.querySelector('#q-1');
        expect(sec.classList.contains('report-app-section')).toBe(true);
        expect(sec.querySelector('h2').textContent).toBe('1. Sargasso Sea: Protection');
        expect(sec.querySelector('.report-intro .blurb').textContent).toBe('How much is under existing measures.');
        expect(sec.querySelector('.report-app-figure .report-number').textContent).toBe('42');
        expect(sec.querySelectorAll('.chunk').length).toBe(1);
        expect(sec.querySelector('.chunk-output')).not.toBe(null);
        expect(doc.querySelector('.report-subtitle').textContent).toMatch(/^Report · /);
        const disclosure = doc.querySelector('.report-disclosure').textContent;
        expect(disclosure).toMatch(/the app's own report/);
        expect(disclosure).not.toMatch(/model|unrecorded/);
        expect(doc.getElementById('session-log')).toBe(null);
        expect(doc.querySelector('.report-toc a[href="#session-log"]')).toBe(null);
    });

    it('puts them before the questions, and says which is which', () => {
        const { doc } = report([appTurn(), turn({ prompt: 'Which EBSA is most fished?', steps: [query()] })]);
        expect([...doc.querySelectorAll('main .report-section h2')].map(h => h.textContent))
            .toEqual(['1. Sargasso Sea: Protection', '2. Which EBSA is most fished?']);
        expect(doc.querySelector('.report-subtitle').textContent).toMatch(/^Report and analysis session/);
        const disclosure = doc.querySelector('.report-disclosure').textContent.replace(/\s+/g, ' ');
        expect(disclosure).toContain("The first section is the app's own report");
        expect(disclosure).toContain('GLM-5.2');
        expect(disclosure).toContain('the text around it was written by the model');
        // the log lists the agent's calls, not the app's
        expect([...doc.querySelectorAll('.log-turn summary')].map(s => s.textContent)).toEqual(['2. Which EBSA is most fished? — 1 call']);
        expect(sessionModels({ turns: [appTurn({ model: { id: 'x' } }), turn()] }).map(m => m.id)).toEqual(['z-ai/glm-5.2']);
        expect(isAppTurn(appTurn())).toBe(true);
        expect(isAppTurn(turn())).toBe(false);
    });

    it('carries its queries into the scripts and notebooks, said to be the app\'s', () => {
        const r = buildScript({ turns: [appTurn()] }, 'r', {});
        expect(r).toMatch(/^# .* - report,/);
        expect(r).toContain("This is the app's own report: the queries are exactly what the app ran.");
        expect(r).not.toMatch(/written by the model/);
        expect(r).toContain('# ---- 1. Sargasso Sea: Protection ----');
        expect(r).toContain("WHERE id = 'WC_13'");
        const mixed = buildQmd({ turns: [appTurn(), turn({ steps: [query()] })] }, {});
        expect(mixed).toContain("The first section is the app's own report");
        expect(mixed).toContain('The other queries are exactly what the agent ran');
    });

    it('cites the datasets its queries read', () => {
        const entries = [{ id: 'x', _rawStac: { id: 'x', title: 'X data', assets: { p: { href: 's3://public-x/hex/', type: 'application/vnd.apache.parquet' } } } }];
        expect(sessionDatasets({ turns: [appTurn()] }, entries).map(d => d.title)).toEqual(['X data']);
    });

    it('builds the whole export for a host with no chat', () => {
        const { html, filename } = buildExport({ turns: [appTurn()] }, {
            appTitle: 'High Seas', exportedAt: new Date(2026, 9, 1, 9, 5), extraCss: '.report-number { font-size: 2rem; }</style><script>',
            catalog: { getAll: () => [] },
        });
        expect(filename).toBe('glen-report-2026-10-01-0905.html');
        expect(html).toContain('<title>High Seas — report, 2026-10-01</title>');
        expect(html).toContain('.report-number { font-size: 2rem; }<\\/style><script>');
        expect(html).not.toContain('</style><script>');
        expect(html).toContain('Sargasso Sea: Protection');
    });

    it('takes the host\'s sections first when the chat exports', async () => {
        let captured = '';
        const RealBlob = globalThis.Blob, realUrl = globalThis.URL;
        const realClick = window.HTMLAnchorElement.prototype.click;
        globalThis.Blob = class { constructor(parts) { captured = parts.join(''); } };
        globalThis.URL = { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} };
        window.HTMLAnchorElement.prototype.click = () => {};
        try {
            const ui = Object.create(ChatUI.prototype);
            ui.config = {};
            ui.messagesEl = document.createElement('div');
            ui.agent = { selectedModel: 'm' };
            ui.exportSections = async () => [appTurn()];
            ui.exportCss = () => '.host-css {}';
            ui.addMessage('user', 'and the fishing?');
            ui.endTurn('done');
            await ui.exportHtml();
            expect(captured.indexOf('Sargasso Sea: Protection')).toBeLessThan(captured.indexOf('and the fishing?'));
            expect(captured).toContain('.host-css {}');
            // a host's failure costs its sections, not the export
            ui.exportSections = async () => { throw new Error('no'); };
            captured = '';
            await ui.exportHtml();
            expect(captured).toContain('and the fishing?');
            expect(captured).not.toContain('Sargasso Sea');
        } finally {
            globalThis.Blob = RealBlob;
            globalThis.URL = realUrl;
            window.HTMLAnchorElement.prototype.click = realClick;
        }
    });
});

describe('the export button and the host\'s sections', () => {
    it('is offered before any question when the host has sections, and follows the host', () => {
        const ui = Object.create(ChatUI.prototype);
        ui.config = {};
        ui.exportConfig = resolveExportConfig({});
        ui.messagesEl = document.createElement('div');
        ui.footerRightEl = document.createElement('div');
        let has = false;
        ui.hasExportSections = () => has;
        ui.initExportButton();
        const btn = ui.footerRightEl.querySelector('#export-btn');
        expect(btn.disabled).toBe(true);
        has = true;
        ui.refreshExport();
        expect(btn.disabled).toBe(false);
    });
});
