import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseAgyModel, validateAgy, agyCommand, agySettings, agyTools, parseAgy, agyTranscript } from '../lib/agy.mjs'
import { runAgent, agentEnv, transcript, foundBeforeScript } from '../lib/agents.mjs'

const jsn = { name: 'jsn', tool: 'jsn', guide: 'Use jsn', allowed_tools: ['Bash(jsn:*)', 'Read', 'Write'], script_commands: ['jsn eval'] }
const bin = new URL('../bin/snbench.mjs', import.meta.url).pathname
// The shapes of the tool step and the result on antigravity.google/docs/cli/headless.
const step = (i, s) => ({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: i, state: 'DONE', ...s } })
const shell = (i, CommandLine, rest) => step(i, { step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.07, tool_info: { name: 'run_command', parameters: { CommandLine }, ...rest } })
const reply = (i, usage) => step(i, { step_type: 'agent_response', usage })
const usage = { input_tokens: 278, output_tokens: 40, thinking_tokens: 5, cache_read_tokens: 30214, total_tokens: 318 }
const result = (r) => ({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok', num_turns: 1, usage, ...r } })
const init = (permission_mode = 'request-review') => ({ event: 'init', init: { cwd: '/x', tools: ['run_command'], permission_mode } })
const ndjson = (...e) => e.map((x) => JSON.stringify(x)).join('\n') + '\n'

test('agy model parsing supports optional #effort suffix and rejects invalid values', () => {
    assert.deepEqual(parseAgyModel(''), { model: null, effort: null })
    assert.deepEqual(parseAgyModel('gemini-4-neon'), { model: 'gemini-4-neon', effort: null })
    assert.deepEqual(parseAgyModel('gemini-4-neon#low'), { model: 'gemini-4-neon', effort: 'low' })
    assert.throws(() => parseAgyModel('gemini-4-neon#bogus'), /effort must be one of/)
    assert.throws(() => parseAgyModel('bad model'), /whitespace/)
})

test('agy may run the adapter\'s own command and nothing else', () => {
    const cmd = agyCommand(jsn, 'gemini-4-neon#low', 'hello')
    assert.deepEqual(cmd, ['agy', '--output-format', 'stream-json', '--disable-slash-commands', '--settings', JSON.stringify(agySettings(jsn)),
        '--model', 'gemini-4-neon', '--effort', 'low', '-p', 'hello'])
    assert.ok(!cmd.includes('--dangerously-skip-permissions'))
    const s = agySettings(jsn)
    assert.deepEqual(s.permissions.allow, ['command(jsn)'])
    assert.equal(s.enableTerminalSandbox, false, 'any command runs unasked inside the sandbox')
    assert.equal(s.agentMode, 'accept-edits', 'the default, auto, runs commands it judges safe')
    assert.doesNotThrow(() => validateAgy(jsn, 'gemini-4-neon#low'))
    assert.throws(() => validateAgy(jsn), /requires --model/)
    assert.throws(() => validateAgy({ ...jsn, mcp: 'mcp.json' }, 'm'), /without MCP/)
    assert.throws(() => validateAgy({ name: 'x', allowed_tools: ['Read'] }, 'm'), /allows a command/)
})

test('parseAgy counts replies, keeps cached tokens apart and reports what went wrong', () => {
    const rec = parseAgy(ndjson(init(), reply(1, usage), shell(2, 'jsn --help', { output: 'Usage' }), reply(3, usage), result()))
    assert.equal(rec.turns, 2, 'num_turns is the number of prompts')
    assert.equal(rec.cost_usd, null)
    assert.deepEqual(rec.tokens, { input: 278, output: 40, cache_read: 30214, cache_write: 0 })
    assert.equal(rec.agent_error, undefined)

    const cut = parseAgy(ndjson(init(), reply(1, usage), reply(2, usage)))
    assert.match(cut.agent_error, /missing terminal/)
    assert.equal(cut.tokens.output, 80, 'a run cut off has its replies added up')
    assert.match(parseAgy(ndjson(result({ status: 'ERROR', error: 'no such model' }))).agent_error, /ERROR: no such model/)
    assert.match(parseAgy(ndjson(init('always-proceed'), result())).agent_error, /every permission approved/)
    assert.match(parseAgy('oops\n' + ndjson(result())).agent_error, /1 malformed/)
})

test('a command is read once over its updates, and a refused one never ran', () => {
    const out = ndjson(
        step(1, { state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'jsn eval "1"' } } }),
        shell(1, 'jsn eval "1"', { output: '1' }),
        shell(2, 'curl https://x', { error: { type: 'permission_denied', message: 'requires approval' } }),
        shell(3, 'jsn nope', { error: { type: 'failed', message: 'exit status 1' } }),
        step(4, { step_type: 'tool', tool_name: 'view_file', tool_info: { name: 'view_file', parameters: {} } }))
    assert.deepEqual(agyTools(out).map((t) => [t.command, t.failed, t.denied]), [['jsn eval "1"', false, false], ['curl https://x', true, true], ['jsn nope', true, false]])
    assert.ok(!agyTranscript(out).includes('curl'))
    const rec = parseAgy(out)
    assert.deepEqual([rec.shell_executions, rec.shell_failures, rec.shell_denied], [2, 1, 1])
})

test('an agy transcript is graded by the same rules as a Claude one', () => {
    const before = ndjson(shell(1, 'jsn records get', { output: 'INC001' }), shell(2, 'jsn eval "x"', { output: '' }))
    const after = ndjson(shell(1, 'jsn eval "x"', { output: 'INC001' }))
    assert.equal(foundBeforeScript(before, ['jsn eval'], 'INC001', 'agy'), true)
    assert.equal(foundBeforeScript(after, ['jsn eval'], 'INC001', 'agy'), false)
    assert.equal(transcript('as it is'), 'as it is')
})

test('runAgent reads an agy run, and agy is not given Claude\'s sign-in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snbench-agy-'))
    const old = process.env.ANTHROPIC_API_KEY
    try {
        const out = ndjson(init(), reply(1, usage), shell(2, 'jsn --help', { output: 'Usage: jsn' }), shell(3, 'jsn eval "1+1"', { output: '2' }), reply(4, usage), result())
        const go = (code) => runAgent({ runner: 'agy', executable: [process.execPath, '-e', code], adapter: jsn, model: 'gemini-4-neon#low', instance: 'https://example.service-now.com', env: { PATH: process.env.PATH }, dir, instruction: 'test task' })
        const rec = await go(`process.stdout.write(${JSON.stringify(out)})`)
        assert.equal(rec.exit_code, 0)
        assert.equal(rec.turns, 2)
        assert.equal(rec.help_calls, 1)
        assert.equal(rec.script_run, 'jsn eval "1+1"')
        assert.equal(rec.agent_command.at(-1), '<prompt>')
        assert.equal((await go('console.error("Error: authentication required"); process.exit(1)')).agent_refused, true)

        process.env.ANTHROPIC_API_KEY = 'test-only'
        assert.equal(agentEnv(jsn, {}, 'agy').ANTHROPIC_API_KEY, undefined)
        assert.equal(agentEnv(jsn, {}, 'claude').ANTHROPIC_API_KEY, 'test-only')
    } finally {
        if (old === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = old
        rmSync(dir, { recursive: true, force: true })
    }
})

test('the command line refuses agy without a model or with --agent-cmd, before it connects', () => {
    const run = (...a) => {
        try {
            return execFileSync(process.execPath, [bin, 'run', '--adapter', 'jsn', '--agent', ...a], { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: process.env.HOME, SNB_INSTANCE: 'http://127.0.0.1:9', SNB_USER: 'a', SNB_PASSWORD: 'b' } })
        } catch (e) { return e.stderr + e.stdout }
    }
    assert.match(run('agy'), /requires --model/)
    assert.match(run('agy', '--model', 'm', '--agent-cmd', 'x'), /only supported with Claude/)
    assert.match(run('other'), /claude, opencode or agy/)
})
