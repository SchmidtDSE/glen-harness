/**
 * Code in the export for MCP tool calls that carry no SQL, such as hexsdm's
 * `fit_sdm` (glen-harness#22): R and Python that send the same call to the
 * same server, a `curl` command in place of SQL, and a query over each
 * parquet file the call made.
 *
 * Only a tool whose server marks it gets a chunk; any other stays a lookup,
 * named in the report's "Consulted" line. The mark is `_meta["glen/export"]`
 * in the tool's listing, read by the registry's `exportMark`.
 *
 * The code sends one `tools/call` POST with no `initialize` and no session,
 * so a marked tool's server must be stateless.
 *
 * DOM-free and free of imports from export-report.js, which uses it.
 */

import { REDACTED_KEYS, scrubCredentials } from './markdown.js';

/** A result's JSON object, or null for anything else. */
function resultObject(step) {
    try {
        const v = JSON.parse(step?.result);
        return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
        return null;
    }
}

const isHttp = (url) => /^https?:\/\//i.test(url || '');

/** Whether a step is a marked call that a reader can send again over HTTP. */
export function isCallStep(step) {
    return Boolean(step?.exportCall && step.source === 'remote' && isHttp(step.server)
        && step.args && typeof step.args === 'object');
}

/** Whether a marked call's own result says that it failed. */
export function isFailedCall(step) {
    if (!isCallStep(step)) return false;
    const r = resultObject(step);
    return Boolean(r && r.status !== 'running' && (r.error || /^(failed|error)$/i.test(r.status || '')));
}

/** Whether a marked call was still running when last heard of. */
export function isRunningCall(step) {
    return resultObject(step)?.status === 'running';
}

/** The run a marked call started, by the field its server names, or null. */
function runId(step) {
    const key = step.exportCall?.poll?.id;
    const id = key ? resultObject(step)?.[key] : null;
    return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

/**
 * The turns with each long call and its polls as one step, whose result is
 * the last one the polls returned. A poll in the call's own turn is dropped;
 * one in a later turn stays there as a lookup. The same call made again in
 * one turn counts as a poll. `stepCount` keeps how many there were. The input is left as it is, for the session log.
 *
 * @param {object[]} turns
 * @returns {object[]}
 */
export function foldCalls(turns) {
    const open = [];   // calls seen so far, as copies: { step, turn, id }
    return (turns || []).map((t, turn) => {
        if (!t.steps?.length) return t;
        const steps = [];
        for (const s of t.steps) {
            const call = isCallStep(s);
            const of = open.find(c => c.step.server === s.server && (call
                ? c.turn === turn && c.step.name === s.name && c.id === runId(s)
                : c.step.exportCall.poll.tool === s.name && c.id === String(s.args?.[c.step.exportCall.poll.id])));
            if (of) {
                if (isRunningCall(of.step) && s.success !== false && resultObject(s)) of.step.result = s.result;
                if (of.turn !== turn) steps.push(s);
                continue;
            }
            const step = call ? { ...s } : s;
            if (call && runId(s)) open.push({ step, turn, id: runId(s) });
            steps.push(step);
        }
        return { ...t, steps, stepCount: t.stepCount ?? t.steps.length };
    });
}

/** The https parquet files a call's result lists under `artifacts`. */
export function callArtifacts(step) {
    const a = resultObject(step)?.artifacts;
    return Object.entries(a && typeof a === 'object' ? a : {})
        .filter(([, url]) => typeof url === 'string' && /^https:\/\/[^?#]+\.parquet$/i.test(url))
        .map(([key, url]) => ({ key, url, sql: `SELECT * FROM read_parquet('${url.replace(/'/g, "''")}')` }));
}

/**
 * The arguments as JSON text: as sent, one line for each, without credentials.
 * JSON, not a literal in each language, so that nothing changes on the way: R
 * would turn a one-element array into a single value.
 */
function argsJson(step) {
    const entries = Object.entries(step.sentArgs || step.args).filter(([k]) => !REDACTED_KEYS.includes(k));
    if (!entries.length) return '{}';
    return scrubCredentials(`{\n${entries.map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n}`);
}

// Names and values from the server go into the code only as quoted strings,
// which JSON, R and Python write alike, never as code.
const q = (v) => JSON.stringify(v);
const literal = (v, lang) => (typeof v !== 'boolean' ? q(v)
    : lang === 'r' ? String(v).toUpperCase() : v ? 'True' : 'False');

/** The comment over a call: what a second run returns. */
function rerunNote(step) {
    const id = runId(step);
    return id
        ? [`# In the app this was ${step.exportCall.poll.id} ${q(id)}. A different one here means that`,
            '# the server ran it again, and its results may differ from the report\'s.']
        : [];
}

/** The `mcp_call` function the chunks use, for the setup chunk; '' for SQL. */
export function callHelper(lang) {
    if (lang === 'r') {
        return `# install.packages(c("httr2", "jsonlite"))   # first time only
library(httr2)
library(jsonlite)

# Call a tool on an MCP server. \`args\` is JSON text, sent as it is.
mcp_call <- function(url, tool, args, token = "") {
  body <- paste0('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":',
                 toJSON(tool, auto_unbox = TRUE), ',"arguments":', args, '}}')
  req <- request(url) |>
    req_headers(Accept = "application/json, text/event-stream") |>
    req_body_raw(body, type = "application/json") |>
    req_timeout(600)
  if (nzchar(token)) req <- req_auth_bearer_token(req, token)
  txt <- trimws(resp_body_string(req_perform(req)))
  if (!startsWith(txt, "{")) {  # the server may answer as an event stream
    lines <- grep("^data:", strsplit(txt, "\\r?\\n")[[1]], value = TRUE)
    txt <- sub("^data:", "", tail(lines, 1))
  }
  msg <- fromJSON(txt, simplifyVector = FALSE)
  if (!is.null(msg$error)) stop(msg$error$message)
  out <- msg$result$content[[1]]$text
  if (isTRUE(msg$result$isError)) stop(out)
  res <- tryCatch(fromJSON(out, simplifyVector = FALSE), error = function(e) out)
  if (is.list(res) && !is.null(res[["error"]])) stop(res[["error"]])
  res
}`;
    }
    if (lang === 'python') {
        return `# pip install requests               # first time only
import json
import time
import requests

def mcp_call(url, tool, args, token=""):
    """Call a tool on an MCP server and return its result."""
    headers = {"Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    r = requests.post(url, headers=headers, timeout=600,
                      json={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": {"name": tool, "arguments": args}})
    r.raise_for_status()
    text = r.content.decode("utf-8").strip()
    if not text.startswith("{"):  # the server may answer as an event stream
        text = [line[5:] for line in text.split("\\n") if line.startswith("data:")][-1]
    msg = json.loads(text)
    if "error" in msg:
        raise RuntimeError(msg["error"]["message"])
    out = msg["result"]["content"][0]["text"]
    if msg["result"].get("isError"):
        raise RuntimeError(out)
    try:
        res = json.loads(out)
    except ValueError:
        return out
    if isinstance(res, dict) and res.get("error"):
        raise RuntimeError(res["error"])
    return res`;
    }
    return '';
}

/**
 * One call as code.
 *
 * @param {object} step - a call step, from {@link foldCalls}
 * @param {string} lang - 'sql' (a curl command) | 'r' | 'python'
 * @param {{r: (s: string) => string, python: (s: string) => string}} quote - raw-string quoting
 * @param {string} [name] - the variable the result lands in
 * @returns {string}
 */
export function wrapCall(step, lang, quote, name = 'res') {
    const args = argsJson(step);
    const poll = step.exportCall.poll;
    const url = q(step.server);
    const token = '# The server asks for a token: set MCP_TOKEN in the environment first.';
    const note = [...rerunNote(step), ...(step.auth ? [token] : [])];

    if (lang === 'r') {
        const auth = step.auth ? ', token = Sys.getenv("MCP_TOKEN")' : '';
        const pollArgs = poll && [`${q(poll.id)} = ${name}[[${q(poll.id)}]]`,
            ...Object.entries(poll.args).map(([k, v]) => `${q(k)} = ${literal(v, 'r')}`)].join(', ');
        return [...note,
            `${name} <- mcp_call(${url}, ${q(step.name)}, ${quote.r(args)}${auth})`,
            ...(poll ? [
                `while (identical(${name}$status, "running")) {`,
                '  Sys.sleep(1)',
                `  ${name} <- mcp_call(${url}, ${q(poll.tool)}, toJSON(list(${pollArgs}), auto_unbox = TRUE)${auth})`,
                '}'] : []),
        ].join('\n');
    }
    if (lang === 'python') {
        const auth = step.auth ? ', token=os.environ["MCP_TOKEN"]' : '';
        const pollArgs = poll && [`${q(poll.id)}: ${name}[${q(poll.id)}]`,
            ...Object.entries(poll.args).map(([k, v]) => `${q(k)}: ${literal(v, 'python')}`)].join(', ');
        return [...note, ...(step.auth ? ['import os'] : []),
            `${name} = mcp_call(${url}, ${q(step.name)}, json.loads(${quote.python(args)})${auth})`,
            ...(poll ? [
                `while ${name}.get("status") == "running":`,
                '    time.sleep(1)',
                `    ${name} = mcp_call(${url}, ${q(poll.tool)}, {${pollArgs}}${auth})`] : []),
        ].join('\n');
    }
    const sh = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    const body = `{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": ${q(step.name)}, "arguments": ${args}}}`;
    return ['# This call has no SQL. The same request over HTTP:', ...note,
        ...(poll ? [`# While its status is "running", call ${q(poll.tool)} with its ${poll.id}.`] : []),
        `curl ${sh(step.server)} \\`,
        "  -H 'Content-Type: application/json' \\",
        "  -H 'Accept: application/json, text/event-stream' \\",
        ...(step.auth ? ['  -H "Authorization: Bearer $MCP_TOKEN" \\'] : []),
        `  -d ${sh(body)}`,
    ].join('\n');
}

/** The line that shows a call's result in a script. */
export function showCall(name, lang) {
    return lang === 'r'
        ? `cat(toJSON(${name}, pretty = TRUE, auto_unbox = TRUE, null = "null", digits = NA), "\\n")`
        : `print(json.dumps(${name}, indent=2))`;
}

/**
 * Code that reads one parquet file a call made. R and Python take its address
 * from the call's new result, since a server may keep its files only for a
 * while; SQL has the address recorded in the session.
 */
export function wrapArtifact(artifact, lang, name = 'df', res = 'res') {
    if (lang === 'r') {
        return '# R rounds 64-bit integers such as H3 cell ids: CAST them to VARCHAR before joining on them.\n' +
            `${name} <- dbGetQuery(con, paste0("SELECT * FROM read_parquet('", ${res}$artifacts[[${q(artifact.key)}]], "')"))`;
    }
    if (lang === 'python') return `${name} = con.read_parquet(${res}["artifacts"][${q(artifact.key)}]).df()`;
    return artifact.sql;
}
