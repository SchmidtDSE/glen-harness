// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import {
    buildReportHtml, buildScript, buildQmd, buildIpynb, buildSessionFiles, buildSetupSnippet,
    classifyStep, sessionQueries,
} from '../ui/export-report.js';
import { foldCalls } from '../ui/export-calls.js';
import { ChatUI } from '../ui/chat-ui.js';
import { ToolRegistry, exportMark } from '../src/tool-registry.js';

/** glen-harness#22 — R and Python for marked MCP calls that carry no SQL. */

const SERVER = 'https://app.example.org/api/sdm';
const META = { 'glen/export': { call: true, poll: { tool: 'get_result', id: 'run_id', args: { wait_seconds: 60 } } } };
const MARK = exportMark({ _meta: META });
const ARGS = { occurrences: { gbif: { species: 'Ambystoma californiense' } }, algorithms: ['rf'] };
const PARQUET = 'https://s3.example.org/sdm/ab12/predictions.parquet';
const running = JSON.stringify({ status: 'running', run_id: 'ab12' });
const done = JSON.stringify({ status: 'done', run_id: 'ab12', artifacts: {
    predictions_parquet: PARQUET, map: 'https://x.example.org/map/ab12', private: 's3://b/x.parquet', map_layers: {},
} });

const fit = (over) => ({
    name: 'fit', source: 'remote', success: true, server: SERVER, args: ARGS, exportCall: MARK, result: done, ...over,
});
const poll = (result, over) => ({
    name: 'get_result', source: 'remote', success: true, server: SERVER, args: { run_id: 'ab12', wait_seconds: 30 }, result, ...over,
});
const turn = (steps, over) => ({
    prompt: 'fit it', model: null, startedAt: '2027-01-02T19:00:00Z', status: 'done', steps, answer: null, notes: [], ...over,
});
function report(turns, opts) {
    return new DOMParser().parseFromString(buildReportHtml({ turns }, { exportedAt: new Date('2027-01-02T20:00:00Z'), ...opts }), 'text/html');
}
const variant = (doc, lang, i = 0) => doc.querySelectorAll(`main .code-variant[data-lang="${lang}"]`)[i].textContent;

describe('exportMark', () => {
    it('reads the server\'s mark, and only a mark that says call', () => {
        expect(MARK).toEqual({ poll: { tool: 'get_result', id: 'run_id', args: { wait_seconds: 60 } } });
        expect(exportMark({ _meta: { 'glen/export': { call: true } } })).toEqual({});
        for (const t of [{}, { _meta: {} }, { _meta: { 'glen/export': 'x' } }, { _meta: { 'glen/export': { call: 'yes' } } }]) {
            expect(exportMark(t)).toBe(null);
        }
    });

    it('keeps only single values for the poll, and no id that is not a plain name', () => {
        const at = (p) => exportMark({ _meta: { 'glen/export': { call: true, poll: p } } });
        expect(at({ tool: 't', id: 'id', args: { a: 1, b: [1], c: null, id: 'x' } }).poll.args).toEqual({ a: 1 });
        expect(at({ tool: 't', id: 'id\nimport os' })).toEqual({});
    });
});

describe('the registry and the session record', () => {
    async function run({ meta = META, headers = {}, rewriter = null } = {}) {
        const registry = new ToolRegistry();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        registry.registerRemote([{ name: 'fit', description: '', inputSchema: {}, _meta: meta }],
            { serverUrl: SERVER, headers, callTool: async () => done }, rewriter);
        return registry.execute('fit', ARGS);
    }

    it('carries the mark on a marked tool\'s result only', async () => {
        const r = await run();
        expect(r).toMatchObject({ exportCall: MARK, server: SERVER });
        expect(r).not.toHaveProperty('auth');
        expect(r).not.toHaveProperty('sentArgs');
        expect(await run({ meta: null })).not.toHaveProperty('exportCall');
    });

    it('says that a token was sent, never the token, and keeps rewritten arguments', async () => {
        const r = await run({ headers: { Authorization: 'Bearer hunter2' }, rewriter: (_, a) => ({ ...a, extra: 1 }) });
        expect(r.auth).toBe(true);
        expect(r.sentArgs).toEqual({ ...ARGS, extra: 1 });
        expect(JSON.stringify(r)).not.toContain('hunter2');
    });

    it('reaches the step the export reads', async () => {
        const result = await run({ headers: { Authorization: 'Bearer hunter2' } });
        const rec = { steps: [], _calls: new Map([[1, [{ function: { name: 'fit', arguments: JSON.stringify(ARGS) } }]]]) };
        ChatUI.prototype._recordResults.call({ _recordCurrent: () => rec }, [result], 1);
        expect(rec.steps[0]).toMatchObject({ name: 'fit', args: ARGS, exportCall: MARK, auth: true, server: SERVER });
        expect(classifyStep(rec.steps[0])).toBe('chunk');
    });
});

describe('which calls become code', () => {
    it('leaves an unmarked tool, and a server with no web address, as lookups', () => {
        expect(classifyStep(fit({ exportCall: undefined }))).toBe('consult');
        expect(classifyStep(fit({ server: undefined }))).toBe('consult');
        expect(classifyStep(poll(done))).toBe('consult');
    });

    it('counts a run that failed on the server as failed', () => {
        expect(classifyStep(fit({ result: '{"status":"failed","error":"no records"}' }))).toBe('failed');
        expect(classifyStep(fit({ result: running }))).toBe('chunk');
    });
});

describe('foldCalls', () => {
    it('makes one step of a call and its polls, with the last result', () => {
        const turns = [turn([fit({ result: running }), poll(running), poll(done)])];
        const [t] = foldCalls(turns);
        expect(t.steps.map(s => [s.name, s.result])).toEqual([['fit', done]]);
        expect(t.stepCount).toBe(3);
        expect(turns[0].steps).toHaveLength(3);
        expect(turns[0].steps[0].result).toBe(running);
        expect(foldCalls(foldCalls(turns))).toEqual(foldCalls(turns));
    });

    it('takes the result from a later question\'s poll, which stays there as a lookup', () => {
        const [a, b] = foldCalls([turn([fit({ result: running })]), turn([poll(done)])]);
        expect(a.steps[0].result).toBe(done);
        expect(b.steps.map(s => s.name)).toEqual(['get_result']);
    });

    it('takes the same call made again for a poll, and another run or server for its own', () => {
        expect(foldCalls([turn([fit({ result: running }), fit()])])[0].steps.map(s => s.result)).toEqual([done]);
        const other = poll(done.replace('ab12', 'ff'), { args: { run_id: 'ff' } });
        const steps = foldCalls([turn([fit({ result: running }), other, poll(done, { server: 'https://other.example.org' })])])[0].steps;
        expect(steps).toHaveLength(3);
        expect(steps[0].result).toBe(running);
    });

    it('ignores a poll that failed', () => {
        expect(foldCalls([turn([fit({ result: running }), poll('Error: gone', { success: false })])])[0].steps[0].result).toBe(running);
    });
});

describe('the report', () => {
    it('shows the call once with its final result, then the file it made', () => {
        const doc = report([turn([fit({ result: running }), poll(running), poll(done)])]);
        const chunks = [...doc.querySelectorAll('main .chunk')];
        expect(chunks).toHaveLength(2);
        expect(chunks[0].querySelector('.chunk-output').textContent).toBe(JSON.stringify(JSON.parse(done), null, 2));
        expect(chunks[1].querySelector('.chunk-effect').textContent).toContain('not run in the app');
        expect(variant(doc, 'sql', 1)).toBe(`SELECT * FROM read_parquet('${PARQUET}')`);
        expect(doc.querySelector('.report-consulted')).toBe(null);
        expect(doc.querySelector('.report-meta').textContent).toContain('3 tool calls');
        expect(doc.querySelectorAll('#session-log .log-call')).toHaveLength(3);
    });

    it('sends the recorded arguments in each language, and adds mcp_call to the setup', () => {
        const doc = report([turn([fit()])], { basename: 'b' });
        const line = '  "algorithms": ["rf"]';
        for (const lang of ['r', 'python', 'sql']) {
            expect(variant(doc, lang)).toContain(line);
            expect(variant(doc, lang)).toContain(SERVER);
            expect(variant(doc, lang)).toContain('run_id "ab12"');
        }
        expect(variant(doc, 'sql')).toContain('curl ');
        expect(doc.querySelector('#setup .code-variant[data-lang="r"]').textContent).toContain('mcp_call <- function');
        expect(doc.querySelector('#setup .code-variant[data-lang="python"]').textContent).toContain('def mcp_call');
        expect(doc.querySelectorAll('.export-download-controls button')).toHaveLength(4);
    });

    it('says when a call had not finished', () => {
        expect(report([turn([fit({ result: running })])]).querySelector('main .chunk-effect').textContent).toContain('Still running');
    });

    it('leaves a session without marked calls as it was', () => {
        const doc = report([turn([fit({ exportCall: undefined })])]);
        expect(doc.querySelector('.report-consulted').textContent).toContain('fit');
        expect(doc.querySelectorAll('main .chunk')).toHaveLength(0);
        expect(doc.querySelector('#setup').textContent).not.toContain('mcp_call');
        expect(buildSetupSnippet('r')).not.toContain('httr2');
    });
});

describe('the scripts and notebooks', () => {
    const Q = 'SELECT 1';
    const session = { turns: [turn([{ name: 'query', source: 'remote', success: true, args: { sql: Q }, result: '' }, fit(),
        { name: 'query', source: 'remote', success: true, args: { sql: Q }, result: '' }])] };

    it('numbers the call and its file with the queries', () => {
        expect(sessionQueries(session)[0].queries.map(q => [q.n, q.call ? 'call' : q.artifact ? `file of ${q.from}` : q.sql]))
            .toEqual([[1, Q], [2, 'call'], [3, 'file of 2'], [4, Q]]);
    });

    it('reads the file from the new result, not the recorded address', () => {
        expect(buildScript(session, 'r')).toContain('res2$artifacts[["predictions_parquet"]]');
        expect(buildScript(session, 'python')).toContain('df3 = con.read_parquet(res2["artifacts"]["predictions_parquet"]).df()');
        expect(buildScript(session, 'python')).not.toContain(PARQUET);
    });

    it('waits for a run in every form', () => {
        expect(buildScript(session, 'python')).toContain('{"run_id": res2["run_id"], "wait_seconds": 60}');
        expect(buildQmd(session)).toContain('while (identical(res2$status, "running"))');
        const cells = JSON.parse(buildIpynb(session)).cells.filter(c => c.cell_type === 'code');
        expect(cells).toHaveLength(5);
        expect(cells[2].source).toContain('while res2.get("status") == "running"');
    });

    it('reads a token from the environment only where the server took one', () => {
        for (const f of buildSessionFiles({ turns: [turn([fit({ auth: true })])] })) expect(f.text).toContain('MCP_TOKEN');
        for (const f of buildSessionFiles(session)) expect(f.text).not.toContain('MCP_TOKEN');
    });

    it('leaves credentials out of the arguments and the result', () => {
        const leaky = fit({ args: { ...ARGS, s3_secret: 'hunter2', url: 'https://b/k?X-Amz-Signature=deadbeef12' } });
        for (const f of buildSessionFiles({ turns: [turn([leaky])] })) {
            expect(f.text).not.toContain('hunter2');
            expect(f.text).not.toContain('deadbeef12');
        }
    });

    it('writes names from the server as strings, never as code', () => {
        const mark = exportMark({ _meta: { 'glen/export': { call: true, poll: { tool: 'x"); evil(', id: 'run_id', args: { 'k"': true } } } } });
        const s = { turns: [turn([fit({ exportCall: mark })])] };
        expect(buildScript(s, 'r')).toContain('"x\\"); evil("');
        expect(buildScript(s, 'r')).toContain('"k\\"" = TRUE');
        expect(buildScript(s, 'python')).toContain('"k\\"": True');
    });
});
