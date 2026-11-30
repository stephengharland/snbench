import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAgyModel, validateAgy, agyCommand, parseAgy, agyTranscript } from '../lib/agy.mjs'
import { runAgent } from '../lib/agents.mjs'

test('agy model parsing supports optional #effort suffix and rejects invalid values', () => {
    assert.deepEqual(parseAgyModel(''), { model: null, effort: null })
    assert.deepEqual(parseAgyModel('gemini-4-neon'), { model: 'gemini-4-neon', effort: null })
    assert.deepEqual(parseAgyModel('gemini-4-neon#low'), { model: 'gemini-4-neon', effort: 'low' })
    assert.throws(() => parseAgyModel('gemini-4-neon#bogus'), /effort must be one of/)
    assert.throws(() => parseAgyModel('bad model'), /whitespace/)
})

test('agy command builds headless stream-json invocation and rejects MCP adapters', () => {
    assert.deepEqual(agyCommand('gemini-4-neon#low', 'hello'), [
        'agy',
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
        '--model', 'gemini-4-neon',
        '--effort', 'low',
        '-p', 'hello',
    ])
    assert.doesNotThrow(() => validateAgy({ name: 'jsn' }, 'gemini-4-neon#low'))
    assert.throws(() => validateAgy({ name: 'onlyflows', mcp: 'mcp.json' }, 'gemini-4-neon'), /without MCP/)
})

test('parseAgy extracts turns, usage, and errors from stream-json output', () => {
    const out = [
        JSON.stringify({ event: 'init', conversation_id: 'c1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 100, output_tokens: 15, thinking_tokens: 10, cache_read_tokens: 50 } } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', num_turns: 1, usage: { input_tokens: 100, output_tokens: 15, thinking_tokens: 10, cache_read_tokens: 50 } } }),
    ].join('\n')
    const rec = parseAgy(out)
    assert.equal(rec.turns, 1)
    assert.equal(rec.cost_usd, null)
    assert.deepEqual(rec.tokens, { input: 100, output: 15, reasoning: 10, cache_read: 50, cache_write: 0 })
    assert.equal(rec.agent_error, undefined)

    const failed = parseAgy(JSON.stringify({ event: 'result', result: { status: 'FAILED', num_turns: 1 } }))
    assert.match(failed.agent_error, /FAILED/)
})

test('agyTranscript adapts run_command steps and runAgent executes fixture child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snbench-agy-'))
    try {
        const fixture = [
            JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'run_command', run_command: { command: 'jsn --help', output: 'Usage: jsn' } } }),
            JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'run_command', run_command: { command: 'jsn eval "1+1"', output: '2' } } }),
            JSON.stringify({ event: 'result', result: { status: 'SUCCESS', num_turns: 2, usage: { input_tokens: 200, output_tokens: 40, thinking_tokens: 5, cache_read_tokens: 20 } } }),
        ].join('\n')
        assert.match(agyTranscript(fixture), /"name":"Bash"/)

        const rec = await runAgent({
            runner: 'agy',
            executable: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(fixture + '\n')})`],
            adapter: { name: 'jsn', tool: 'jsn', guide: 'Use jsn', script_commands: ['jsn eval'] },
            model: 'gemini-4-neon#low',
            instance: 'https://example.service-now.com',
            env: { PATH: process.env.PATH },
            dir,
            instruction: 'test task',
        })
        assert.equal(rec.exit_code, 0)
        assert.equal(rec.turns, 2)
        assert.equal(rec.help_calls, 1)
        assert.equal(rec.script_run, 'jsn eval "1+1"')
        assert.deepEqual(rec.tokens, { input: 200, output: 40, reasoning: 5, cache_read: 20, cache_write: 0 })
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
