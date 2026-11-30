// Antigravity CLI (agy) runner support: command builder, stream-json parser, and transcript adapter.
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

export function parseAgyModel(model) {
    if (!model) return { model: null, effort: null }
    const [name, effort, extra] = String(model).split('#')
    if (extra !== undefined || /\s/.test(String(model))) {
        throw new Error('--agent agy --model must not contain whitespace or multiple #effort suffixes')
    }
    if (effort && !EFFORTS.has(effort)) {
        throw new Error(`--agent agy effort must be one of: ${[...EFFORTS].join(', ')}`)
    }
    return { model: name || null, effort: effort || null }
}

export function validateAgy(adapter, model) {
    if (model) parseAgyModel(model)
    if (adapter?.mcp) throw new Error('Antigravity (--agent agy) currently supports CLI adapters without MCP')
}

export function agyCommand(model, promptText = '<prompt>') {
    const { model: modelName, effort } = parseAgyModel(model)
    return [
        'agy',
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
        ...(modelName ? ['--model', modelName] : []),
        ...(effort ? ['--effort', effort] : []),
        '-p', promptText,
    ]
}

export function agyTools(out) {
    const tools = new Map()
    for (const line of out.split('\n')) {
        let e
        try { e = JSON.parse(line) } catch { continue }
        const s = e?.step_update
        if (e?.event !== 'step_update' || !s) continue
        const cmd = s.run_command?.command || s.command_line || s.input?.command
        const isCmd = s.step_type === 'run_command' || s.tool_name === 'run_command' || Boolean(s.run_command)
        if (!isCmd || !cmd) continue
        const id = String(s.step_index ?? s.tool_call_id ?? tools.size)
        const prev = tools.get(id) || { id, command: String(cmd), output: '', failed: false }
        if (typeof s.output === 'string') prev.output = s.output
        else if (typeof s.run_command?.output === 'string') prev.output = s.run_command.output
        if (s.state === 'ERROR' || s.error) prev.failed = true
        tools.set(id, prev)
    }
    return [...tools.values()]
}

// Convert agy run_command step updates into Claude-style tool_use/tool_result NDJSON
// so upstream discovery() and scriptRun() work consistently.
export function agyTranscript(out) {
    const events = []
    for (const t of agyTools(out)) {
        events.push({ message: { content: [{ type: 'tool_use', name: 'Bash', id: t.id, input: { command: t.command } }] } })
        events.push({ message: { content: [{ type: 'tool_result', tool_use_id: t.id, content: t.output }] } })
    }
    return events.map(e => JSON.stringify(e)).join('\n')
}

export function parseAgy(out) {
    let result = null
    let turns = 0
    const errors = []
    let malformed = 0
    const summed = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 }

    for (const line of out.split('\n').filter(x => x.trim())) {
        let e
        try { e = JSON.parse(line) } catch { malformed++; continue }
        if (!e || typeof e !== 'object' || Array.isArray(e)) { malformed++; continue }
        if (e.event === 'error' || e.error) errors.push(JSON.stringify(e.error || e).slice(0, 200))
        if (e.event === 'step_update' && e.step_update?.state === 'DONE' && e.step_update?.step_type === 'agent_response') {
            turns++
            const u = e.step_update.usage
            if (u) {
                summed.input += Number(u.input_tokens || 0)
                summed.output += Number(u.output_tokens || 0)
                summed.reasoning += Number(u.thinking_tokens || 0)
                summed.cache_read += Number(u.cache_read_tokens || 0)
            }
        }
        if (e.event === 'result' && e.result) result = e.result
    }

    const u = result?.usage
    const tokens = u ? {
        input: Number(u.input_tokens || 0),
        output: Number(u.output_tokens || 0),
        reasoning: Number(u.thinking_tokens || 0),
        cache_read: Number(u.cache_read_tokens || 0),
        cache_write: 0,
    } : summed

    if (result && result.status && result.status !== 'SUCCESS') {
        errors.push(`agy result status: ${result.status}`)
    }
    if (!result && !errors.length) errors.push('missing terminal agy result event')
    if (malformed) errors.push(`${malformed} malformed stream line(s)`)

    return {
        turns: result?.num_turns ?? turns,
        tokens,
        cost_usd: null,
        ...(errors.length ? { agent_error: errors.join('; ') } : {}),
    }
}
