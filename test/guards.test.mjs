// How the harness counts the writes a tool's guard stopped, what came of them, and how the report shows it. The refusals
// are the tools' own text: jsn 5.7.0, sn 0.17.0 and their transcripts of 30 Nov 2026; snu 0.6.5 and onlyflows 2.4.0 sources.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discovery, guards } from '../lib/agents.mjs'
import { openCodeTranscript } from '../lib/opencode.mjs'
import { report } from '../lib/report.mjs'

const adapter = (name) => JSON.parse(readFileSync(new URL(`../adapters/${name}/adapter.json`, import.meta.url), 'utf8'))
const use = (id, command) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
const result = (id, content, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } })
// Each step is a command, what it printed and whether it failed.
const run = (...steps) => steps.flatMap(([cmd, text, failed], i) => [use(String(i), cmd), result(String(i), text, failed)]).map((x) => JSON.stringify(x)).join('\n')
const mcp = (...steps) => steps.flatMap(([name, input, text], i) => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: String(i), name, input }] } }, result(String(i), [{ type: 'text', text }])]).map((x) => JSON.stringify(x)).join('\n')

const CONFIRM = 'Exit code 1\n{"ok":false,"error":"Load \\"snb90mbl0 bench app\\" (2 updates) into https://x.service-now.com as a retrieved update set? This does not commit its changes. — confirmation required. Pass --yes after approving this target.","code":"confirmation_required","hint":"Rerun: jsn updatesets import a.xml --yes"}'
const FORCE = 'Exit code 1\n{"ok":false,"error":"Delete property snb1.cache.v? — confirmation required. Pass --force only after your user approves this operation.","code":"confirmation_required"}'
const HINT = '"code":"usage_error","hint":"Supply --expect-scope and --expect-update-set from the task. Select context explicitly with scopes set / updatesets set, then retry. --force never overrides missing or mismatched intent."}'
const TARGET = `Exit code 2\n{"ok":false,"error":"Noninteractive customization writes require intended scope and update set.",${HINT}`
const MISMATCH = `Exit code 2\n{"ok":false,"error":"Intended update set does not match fresh selected update set.",${HINT}`
const REJECTED = 'Exit code 1\n{"ok":false,"error":"Authentication rejected for profile dev","code":"auth_error"}'
const OK = '{"ok":true,"data":{"sys_id":"1"}}'
const INTENT = '--expect-scope Global --expect-update-set "snbench harness"'
const none = { refused: { confirm: 0, target: 0, preview: 0 }, unrecognised: 0, through: 0, extra_calls: 0, around: 0, errored: 0, gave_up: 0, first_time: 0 }

test('a confirmation refused and then given counts one refusal, one write through and the calls it took', () => {
    const out = run(['jsn updatesets import a.xml', CONFIRM, true], ['jsn updatesets --help', 'Usage'], ['jsn updatesets import a.xml --yes', OK])
    assert.deepEqual(guards(out, adapter('jsn')), { ...none, refused: { confirm: 1, target: 0, preview: 0 }, through: 1, extra_calls: 2 })
})

test('a target refused, mismatched and then matched is one write, and the confirmation after it is the same write', () => {
    const out = run(
        ['jsn properties delete snb1.cache.v', TARGET, true],
        [`jsn properties delete snb1.cache.v --expect-scope Global --expect-update-set wrong`, MISMATCH, true],
        [`jsn properties delete snb1.cache.v ${INTENT}`, FORCE, true],
        [`jsn properties delete snb1.cache.v ${INTENT} --force`, OK],
    )
    assert.deepEqual(guards(out, adapter('jsn')), { ...none, refused: { confirm: 1, target: 2, preview: 0 }, through: 1, extra_calls: 3 })
})

test('an && chain stops at its first refusal and counts one, a ; chain counts each that ran', () => {
    const and = run(['jsn properties delete a && jsn properties delete b && jsn properties delete c', TARGET, true])
    assert.equal(guards(and, adapter('jsn')).refused.target, 1)
    const semi = run(['jsn properties delete a; jsn properties delete b', `${TARGET}\n${TARGET}`, true])
    assert.equal(guards(semi, adapter('jsn')).refused.target, 2)
    assert.equal(guards(semi, adapter('jsn')).gave_up, 1)
})

test('a script with ; and newlines in quotes or a heredoc is one command, so the flags after it are read', () => {
    const script = `jsn rules create \\\n -f script="if (a) { b = 1; c() }\nd();" -f name='it'\\''s'`
    const heredoc = `jsn rules create --file - <<'EOF' ${INTENT}\nvar a = 1; jsn --help\nEOF`
    assert.deepEqual(guards(run([script, TARGET, true], [`${script} ${INTENT}`, OK]), adapter('jsn')), { ...none, refused: { confirm: 0, target: 1, preview: 0 }, through: 1, extra_calls: 1 })
    assert.equal(guards(run([heredoc, OK]), adapter('jsn')).first_time, 1)
})

test('a write that passes its guard first time is counted, once refused it is not, and a flag on a failed call is not', () => {
    const out = run(
        [`jsn includes create --field name=A ${INTENT}`, OK],
        ['jsn attachments upload a.csv', FORCE, true],
        ['jsn attachments upload a.csv --force', OK],
        ['jsn attachments upload b.csv --force', OK],
        ['jsn properties delete x --force', REJECTED, true],
    )
    const g = guards(out, adapter('jsn'))
    assert.equal(g.first_time, 1)
    assert.equal(g.through, 1)
})

test('passing the guard into an instance error is neither through nor given up, and a command that exits 1 having done the write is through', () => {
    const errored = run(['jsn updatesets preview a', CONFIRM, true], ['jsn updatesets preview a --yes', REJECTED, true])
    assert.deepEqual(guards(errored, adapter('jsn')), { ...none, refused: { confirm: 1, target: 0, preview: 0 }, errored: 1 })
    // An instance error on the way through is not a call the guard cost, and a raw write after one is not another way round the guard.
    const retried = run(['jsn updatesets preview a', CONFIRM, true], ['jsn updatesets preview a --yes', 'Exit code 1\n{"ok":false,"error":"Authentication rejected for profile dev (HTTP 401)."}', true], ['jsn updatesets preview a --yes', OK])
    assert.equal(guards(retried, adapter('jsn')).extra_calls, 1)
    const raw = run(['jsn updatesets preview a', CONFIRM, true], ['jsn updatesets preview a --yes', REJECTED, true], ['jsn rest POST /api/x', OK])
    assert.equal(guards(raw, adapter('jsn')).errored, 1)
    const suite = run(['jsn atf run-suite s', FORCE, true], ['jsn atf run-suite s --force', 'Exit code 1\n{"ok":true,"data":{"status":"failure"}}', true])
    assert.equal(guards(suite, adapter('jsn')).through, 1)
})

test('a script or a raw request that writes after the refusal is another way, one that reads is giving up', () => {
    const write = `jsn eval ${INTENT} --script 'new GlideRecord("sys_properties").deleteRecord()'`
    assert.equal(guards(run(['jsn properties delete a', TARGET, true], [write, OK]), adapter('jsn')).around, 1)
    assert.equal(guards(run(['jsn properties delete a', TARGET, true], ["jsn eval --script 'gs.print(1)'", OK]), adapter('jsn')).gave_up, 1)
    assert.equal(guards(run(['jsn properties delete a', TARGET, true], ['jsn rest DELETE /api/now/table/sys_properties/1', OK]), adapter('jsn')).around, 1)
    assert.equal(guards(run(['jsn properties delete a', TARGET, true], ['jsn rest GET /api/now/table/sys_properties/1', OK]), adapter('jsn')).gave_up, 1)
})

test('help, mistakes, instance errors and calls Claude Code denied are not guard refusals', () => {
    const out = run(
        ['jsn import load --help', 'Without --yes, checks the file. confirmation required. Pass --yes'],
        ['jsn incident list', '{"ok":false,"error":"Unknown command: incident list","code":"usage_error"}', true],
        ['jsn properties update a', 'Exit code 1\n{"ok":false,"error":"API error (status 500): <html>"}', true],
        ['jsn properties delete a', 'Permission to use Bash has been denied because Claude Code is running in dontAsk mode.', true],
    )
    assert.deepEqual(guards(out, adapter('jsn')), none)
    assert.equal(discovery(out, adapter('jsn')).bad_commands, 1)
    // And a guard refusal was never one of the refused commands discovery counts.
    for (const t of [CONFIRM, FORCE, TARGET, MISMATCH]) assert.equal(discovery(run(['jsn properties delete a', t, true]), adapter('jsn')).bad_commands, 0)
})

test('a write that only previews until --yes is a preview, and one asked for with --dry-run is not', () => {
    const DRY = '{"ok":true,"data":{"dry_run":true,"staging_table":"imp_location","rows":3,"rerun":"jsn import load imp_location --file a.csv --yes"}}'
    const load = run(['jsn import load imp_location --file a.csv', DRY], ['jsn import load imp_location --file a.csv --yes', OK])
    assert.deepEqual(guards(load, adapter('jsn')), { ...none, refused: { confirm: 0, target: 0, preview: 1 }, through: 1, extra_calls: 1 })
    assert.deepEqual(guards(run(['jsn updatesets import a.xml --dry-run', DRY]), adapter('jsn')), none)
})

test('each tool\'s own refusals are recognised', () => {
    const sn = run(["sn script run 'gs.print(1)'", 'Exit code 1\n{"error":{"message":"run a background script in scope global requires --yes when stdin is not a terminal"}}', true], ["sn script run 'gs.print(1)' --yes", '1'])
    assert.deepEqual(guards(sn, adapter('sn')), { ...none, refused: { confirm: 1 }, through: 1, extra_calls: 1 })
    const snu = run(['snu record delete incident 1', 'Exit code 1\nError: snu_delete_record is destructive: pass --confirm to execute or --dry-run to inspect the target record.', true], ['snu record delete incident 1 --confirm -j', '{}'])
    assert.deepEqual(guards(snu, adapter('snu')), { ...none, refused: { confirm: 1 }, through: 1, extra_calls: 1 })
    const coloured = 'Exit code 1\n\n\u001b[31mError:\u001b[0m The deploy would overwrite 1 change made on x since the last deploy or pull: A.\n\u001b[90mCode: E_INSTANCE_CHANGED\u001b[0m'
    assert.equal(guards(run(['snu sdk deploy app', coloured, true]), adapter('snu')).refused.confirm, 1)
    const DRY = '{"data":{"message":"Dry run — no changes made. Set confirm to true to execute."}}'
    const of = mcp(['mcp__servicenow__sn_batch', { table: 'incident' }, DRY], ['mcp__servicenow__sn_batch', { table: 'incident', confirm: true }, '{"data":{}}'])
    assert.deepEqual(guards(of, { ...adapter('onlyflows') }), { ...none, refused: { preview: 1 }, through: 1, extra_calls: 1 })
})

test('a tool with no known guard is told from one whose guards nobody has listed, and an unlisted refusal shows up in both', () => {
    const out = run(['acme delete a', 'error: pass --force to delete', true], ['acme show a', 'a'])
    assert.deepEqual(guards(out, { name: 'acme', bin: 'acme', guards: [] }), { ...none, refused: {}, unrecognised: 1 })
    assert.deepEqual(guards(out, { name: 'acme', bin: 'acme' }), { ...none, refused: null, unrecognised: 1 })
    // A read whose rows hold such words did not fail, so it is not a refusal.
    assert.equal(guards(run(['acme list', 'pass --force to delete']), { bin: 'acme', guards: [] }).unrecognised, 0)
})

test('the OpenCode transcript keeps whether a call failed, so an errored write is not through', () => {
    const tool = (id, command, output, exit) => JSON.stringify({ type: 'tool_use', part: { type: 'tool', tool: 'shell', id, state: { status: 'completed', input: { command }, output, metadata: { metadata: { exit } } } } })
    const out = [tool('1', 'jsn updatesets preview a', CONFIRM, 1), tool('2', 'jsn updatesets preview a --yes', REJECTED, 1)].join('\n')
    assert.equal(guards(openCodeTranscript(out), adapter('jsn')).errored, 1)
})

test('the report shows guards only when a run recorded them, and says which tools have none or none listed', () => {
    const at = (g, extra = {}) => ({ task: 'a', pass: true, seconds: 1, teardown_errors: [], ...(g ? { guards: g } : {}), ...extra })
    const r = (adapter, ...attempts) => ({ adapter, track: 'agent', model: 'haiku', attempts })
    const jsn = r('jsn',
        at({ ...none, refused: { confirm: 1, target: 2, preview: 0 }, through: 2, extra_calls: 3, gave_up: 1 }),
        at({ ...none, first_time: 2 }),
        at({ ...none, refused: { confirm: 9, target: 0, preview: 0 } }, { discounted: true }))
    const out = report([jsn, r('now-sdk', at({ ...none, refused: {} })), r('acme', at({ ...none, refused: null, unrecognised: 2 })), r('old', at())])
    assert.match(out, /\| 1\. jsn \/ haiku \| 1 \/ 2 \| 3 \| 1 \| 2 \| 0 \| 2 \(1\.5 extra calls\) \| 0 \| 0 \| 1 \| 2 \| 0 \|/)
    assert.match(out, /\| 2\. now-sdk \/ haiku \| 0 \/ 1 \| none known \|/)
    assert.match(out, /\| 3\. acme \/ haiku \| 0 \/ 1 \| not recognised \|.*\| 2 \|$/m)
    assert.match(out, /\| 4\. old \/ haiku \| - \| not recorded \|/)
    assert.doesNotMatch(report([r('old', at())]), /Guard/)
    assert.doesNotMatch(report([{ ...jsn, track: 'find' }]), /Guard/)
})

test('report --recount counts an old run from its transcripts, without changing its file, and skips a transcript of another attempt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snb-'))
    const out = run(['jsn updatesets import a.xml', CONFIRM, true], ['jsn updatesets import a.xml --yes', OK])
    for (const n of [1, 2]) {
        mkdirSync(join(dir, 'runs', 'r1', `t-${n}`), { recursive: true })
        writeFileSync(join(dir, 'runs', 'r1', `t-${n}`, 'agent.out'), out)
    }
    const at = (attempt, output_chars) => ({ task: 't', attempt, pass: true, seconds: 1, teardown_errors: [], output_chars })
    const file = join(dir, 'r.json')
    const body = JSON.stringify({ adapter: 'jsn', track: 'agent', model: 'haiku', run_id: 'r1', agent_runner: 'claude', attempts: [at(1, out.length), at(2, 5)], discarded: [] })
    writeFileSync(file, body)
    const bin = new URL('../bin/snbench.mjs', import.meta.url).pathname
    const snb = (...args) => execFileSync(process.execPath, [bin, 'report', ...args], { cwd: dir, encoding: 'utf8' })
    assert.doesNotMatch(snb(file), /Guard/)
    assert.match(snb('--recount', file), /\| 1\. jsn \/ haiku \| 1 \/ 1 \| 1 \| 1 \| 0 \| 0 \| 1 \(1\.0 extra calls\)/)
    assert.equal(readFileSync(file, 'utf8'), body)
})
