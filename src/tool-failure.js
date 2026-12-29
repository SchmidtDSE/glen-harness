/**
 * tool-failure.js — What kind of failure a tool call ended in
 * (glen-harness#54), so the agent can say the right thing about it:
 *
 *   call       an error in the call itself, such as bad SQL: change the call
 *   transient  the server or the network: the same call may work in a moment
 *   auth       the server refused the app's credentials: no call will work
 *
 * ToolRegistry sets `failure` on a result when a remote call throws. A server
 * may also return an outage behind it as text, as geo-query does when DuckDB
 * cannot reach the data; only those messages are recognised by their wording.
 */

/** The kind of an error thrown by a remote call (MCPClient#callTool). */
export function errorKind(err) {
    const text = String(err?.message || err || '');
    // The SDK reports a refused POST as "Error POSTing to endpoint (HTTP 401): …".
    const status = Number(/\(HTTP (\d{3})\)/.exec(text)?.[1]) || null;
    if (status === 401 || status === 403) return 'auth';
    if (status === 408 || status === 429 || status >= 500) return 'transient';
    if (err?.unavailable || err?.code === -32001 || err?.code === -32000) return 'transient';
    if (/timed? ?out|connection closed|failed to fetch|fetch failed|load failed|networkerror|network error/i.test(text)) return 'transient';
    return 'call';
}

/** DuckDB unable to reach a file: "SQL Error: IO Error: Timeout was reached …", "HTTP Error: … (HTTP 503 …)". */
const STORAGE_OUTAGE = /^\s*(?:SQL\s+)?Error:?\s[\s\S]{0,60}?\b(?:IO|HTTP) Error:[\s\S]*?(?:timeout was reached|timed out|could(?:n't| not) (?:connect|resolve)|connection (?:refused|reset|closed)|\bHTTP (?:code )?(?:429|5\d\d)\b|SlowDown)/i;

/** The kind of a failed result (see isFailedToolResult). */
export function failureKind(result) {
    if (result?.failure) return result.failure;
    return typeof result?.result === 'string' && STORAGE_OUTAGE.test(result.result) ? 'transient' : 'call';
}
