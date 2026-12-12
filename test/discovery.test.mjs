// How the harness counts an agent finding its way to the tool's commands, and how the report shows it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentRefused, discovery } from '../lib/agents.mjs'
import { report } from '../lib/report.mjs'

const use = (id, command) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
const result = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const out = (...l) => l.map((x) => JSON.stringify(x)).join('\n')
const jsn = { tool: 'jsn', search_commands: ['jsn find'] }

test('help, searches and refused commands are counted, and help after the first real command is not help before work', () => {
    const rec = discovery(out(
        use('1', 'jsn --help | head -40'), result('1', 'x'.repeat(100)),
        use('2', 'jsn find sla breach'), result('2', [{ type: 'text', text: 'y'.repeat(20) }]),
        use('3', 'jsn incident list'), result('3', '{"ok":false,"error":"Unknown command: incident list","code":"usage_error"}'),
        use('4', 'jsn incidents list --help'), result('4', 'z'.repeat(5)),
        use('5', 'jsn incidents list --limit 1'), result('5', '[]'),
    ), jsn)
    assert.deepEqual(rec, { help_calls: 3, help_chars: 125, searches: 1, help_before_work: 2, bad_commands: 1, root_help: 1, pages: ['incidents list'], useful_pages: 1, calls_before_work: 4, learned: { page: 1, search: 0, output: 0, root: 0, guessed: 0 } })
})

test('the bare tool is help, but a refused call, another program\'s help and a longer name are not', () => {
    const rec = discovery(out(
        use('1', 'jsn'), result('1', 'usage'),
        use('2', 'jq --help'), result('2', 'jq usage'),
        use('3', 'jsnx --help'), result('3', 'other'),
        use('4', 'jsn records -h'), result('4', 'Permission to use Bash has been denied because Claude Code is running in dontAsk mode.'),
        use('5', 'jsn discovery'), result('5', '{"ok":false,"error":"Unknown command: discovery"}'),
    ), jsn)
    assert.deepEqual(rec, { help_calls: 1, help_chars: 5, searches: 0, help_before_work: 1, bad_commands: 1, root_help: 1, pages: [], useful_pages: 0, calls_before_work: null, learned: { page: 0, search: 0, output: 0, root: 0, guessed: 0 } })
})

test('the report labels runs and shows discovery only when a run recorded it', () => {
    const at = (task, help_calls, searches, extra = {}) => ({ task, pass: true, seconds: 1, teardown_errors: [], help_calls, help_chars: 1000, searches, help_before_work: 1, bad_commands: 0, ...extra })
    const attempts = [at('a', 2, 1), at('a', 4, 0), at('b', 1, 0), at('b', 9, 9, { discounted: true })]
    const out = report([{ adapter: 'jsn', track: 'agent', model: 'sonnet', label: 'catalog', attempts }])
    // Task a: 3 help calls and 0.5 searches; task b: 1 and 0; the discounted attempt is left out.
    assert.match(out, /\| 1\. jsn \/ sonnet, catalog \| 2\.0 \| 1000 \| 0\.3 \| 25% \| 1\.0 \| 0\.00 \|/)
    assert.doesNotMatch(report([{ adapter: 'x', track: 'agent', model: 'haiku', attempts: [{ task: 'a', pass: true, seconds: 1, teardown_errors: [] }] }]), /Help calls/)
})

test('later runs show their per-task score, turns and help read difference from run 1, and runs on different agents are flagged', () => {
    const at = (task, pass, turns, help_chars, agent_model = 'claude-sonnet-5-5') => ({ task, pass, seconds: 1, teardown_errors: [], turns, help_chars, agent_model, claude_code_version: '2.1.308' })
    const one = { adapter: 'jsn', track: 'find', model: 'sonnet', label: 'main', attempts: [at('a', false, 4, 1000), at('a', false, 6, 3000), at('b', true, 3, 1000), at('c', false, 5, 1000)] }
    const two = { adapter: 'jsn', track: 'find', model: 'sonnet', label: 'catalog', attempts: [at('a', true, 3, 4000), at('a', false, 3, 4000), at('b', true, 3, 2000), at('c', true, 2, 1000, 'claude-sonnet-5-6')] }
    const out = report([one, two])
    // Score per task: a +50, b 0, c +100; mean 50, standard deviation 50, standard error 50 / sqrt(3).
    // Turns only where both runs solved the task: b 0. Help read: a +2000, b +1000, c 0; mean 1000, standard error 577.
    assert.match(out, /\| 2\. jsn \/ sonnet \(find\), catalog \| 3 \| \+50\.0 points ± 28\.9 \| 2 \| 0 \| 0\.0 \| \+1000 ± 577 \|/)
    // A run with no help measures, such as an agent-track run from before they were recorded, shows none.
    assert.match(report([{ ...one, attempts: one.attempts.map(({ help_chars, ...x }) => x) }, two]), /\| 2 \| 0 \| 0\.0 \| - \|$/m)
    assert.match(out, /Agents differ across these runs: claude-sonnet-5-5 on Claude Code 2\.1\.308; claude-sonnet-5-6 on Claude Code 2\.1\.308\./)
    assert.doesNotMatch(report([one]), /difference from run 1|Agents differ/)
})

test('each accepted command is put down to the most specific place the agent had read it', () => {
    const rec = discovery(out(
        use('1', 'jsn --help'), result('1', '  CORE  incidents changes, scopes'),
        use('2', 'jsn records --help; jsn acls --help'), result('2', 'list get'),
        use('3', 'jsn find sla'), result('3', 'jsn slas why <task>'),
        use('4', 'jsn records get --table x && jsn changes list'), result('4', '{"breadcrumbs":["jsn changes show CHG1"]}'),
        use('5', 'jsn slas why INC1'), result('5', '{}'),
        use('6', 'jsn changes show CHG1'), result('6', '{}'),
        use('7', 'jsn changes show CHG2'), result('7', '{}'),
        use('8', 'jsn flows list'), result('8', '[]'),
    ), jsn)
    assert.deepEqual(rec.learned, { page: 1, search: 1, output: 1, root: 1, guessed: 1 })
    assert.deepEqual([rec.root_help, rec.pages, rec.useful_pages, rec.calls_before_work], [1, ['records', 'acls'], 1, 3])
})

test('a tool is matched on its bin, through npx and as a help subcommand, and an MCP server counts ToolSearch and refused calls', () => {
    const sn = discovery(out(use('1', 'sn help table list'), result('1', 'x'), use('2', 'sn table list incident'), result('2', '[]')), { tool: 'sn (servicenow-cli, Rust)', bin: 'sn' })
    assert.deepEqual([sn.help_calls, sn.pages, sn.learned.page], [1, ['table list'], 1])
    const sdk = discovery(out(use('1', 'npx now-sdk query --help'), result('1', 'x')), { tool: 'ServiceNow SDK', bin: 'now-sdk' })
    assert.deepEqual(sdk.pages, ['query'])
    const mcpUse = (id, name) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } })
    const rec = discovery(out(mcpUse('1', 'ToolSearch'), result('1', ''), mcpUse('2', 'mcp__servicenow__sn_query'), result('2', 'Input validation error: table'), mcpUse('3', 'mcp__servicenow__sn_query'), result('3', '[]')), { tool: 'OnlyFlows', mcp: 'mcp.json' })
    assert.deepEqual([rec.searches, rec.bad_commands, rec.calls_before_work, rec.learned], [1, 1, 2, undefined])
})

test('the report says what was read, how much of it was used and the passes with and without help', () => {
    const at = (task, pass, pages, useful_pages, extra) => ({ task, pass, seconds: 1, teardown_errors: [], help_calls: pages.length, help_chars: 1, searches: 0, help_before_work: 0, bad_commands: 0, root_help: 0, pages, useful_pages, calls_before_work: 1, learned: { page: useful_pages, search: 0, output: 0, root: 0, guessed: 1 }, ...extra })
    const text = report([{ adapter: 'sn', track: 'agent', model: 'haiku', attempts: [at('a', true, ['table', 'table list'], 1, { root_help: 1 }), at('b', false, [], 0)] }])
    assert.match(text, /\| 1\. sn \/ haiku \| 50% \| 50% \| 50% \| 1\.0 \| 50% \| 1\.0 \| 1\.0 \| 33% \/ 0% \/ 0% \/ 0% \/ 67% \| 1\/1 \| 0\/1 \|/)
})

test('a plan limit or a lapsed Claude Code sign-in is told from an allowed run that reports its limits', () => {
    assert.ok(agentRefused('{"type":"rate_limit_event","rate_limit_info":{"status":"rejected"}}'))
    assert.ok(agentRefused("You've hit your weekly limit"))
    assert.ok(!agentRefused('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","overageStatus":"rejected"}}'))
})
