import { instanceFailed } from './instance-errors.mjs'

// Antigravity CLI (agy) runner: its command, its permissions and its stream-json output, as antigravity.google/docs/cli/headless describes them.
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
    if (!model) throw new Error('--agent agy requires --model <name>, with an optional #effort')
    parseAgyModel(model)
    if (adapter?.mcp) throw new Error('Antigravity (--agent agy) currently supports CLI adapters without MCP')
    if (!agyAllowed(adapter).length) throw new Error('--agent agy needs an adapter that allows a command, such as Bash(jsn:*)')
}

const agyAllowed = (adapter) => (adapter?.allowed_tools || []).map((t) => /^Bash\(([^:]+):\*\)$/.exec(t)?.[1]).filter(Boolean)

// Settings for this one run: the adapter's own commands and edits in the task folder are allowed. Anything else would ask,
// and a headless run refuses what it cannot ask about. The sandbox is off because agy runs any command unasked inside it.
export const agySettings = (adapter) => ({
    agentMode: 'accept-edits',
    toolPermission: 'request-review',
    enableTerminalSandbox: false,
    allowNonWorkspaceAccess: false,
    permissions: { allow: agyAllowed(adapter).map((c) => `command(${c})`), ask: [], deny: [] },
})

export function agyCommand(adapter, model, promptText = '<prompt>') {
    const { model: modelName, effort } = parseAgyModel(model)
    return [
        'agy',
        '--output-format', 'stream-json',
        '--disable-slash-commands',
        '--settings', JSON.stringify(agySettings(adapter)),
        ...(modelName ? ['--model', modelName] : []),
        ...(effort ? ['--effort', effort] : []),
        '-p', promptText,
    ]
}

const lines = (out) => out.split('\n').filter((x) => x.trim()).map((line) => {
    try {
        const e = JSON.parse(line)
        return e && typeof e === 'object' && !Array.isArray(e) ? e : null
    } catch {
        return null
    }
})

// The shell commands it ran, in order. Each comes as step updates that share a step_index, the last one with the output.
export function agyTools(out) {
    const tools = new Map()
    for (const e of lines(out)) {
        const s = e?.event === 'step_update' ? e.step_update : null
        const info = s?.tool_info
        if (!info || (s.tool_name || info.name) !== 'run_command') continue
        const t = tools.get(s.step_index) || { id: String(s.step_index), command: '', output: '', failed: false, denied: false }
        if (info.parameters?.CommandLine) t.command = String(info.parameters.CommandLine)
        if (typeof info.output === 'string') t.output = info.output
        if (info.error) {
            const said = String(info.error.message || info.error.type || '')
            t.failed = true
            t.denied = /permission|denied|not allowed|requires approval/i.test(`${info.error.type} ${said}`) && !t.output
            t.output ||= said
        }
        tools.set(s.step_index, t)
    }
    return [...tools.values()].filter((t) => t.command)
}

// The commands as Claude Code's tool_use and tool_result events, which the grading reads. A refused command never ran.
export function agyTranscript(out) {
    return agyTools(out).filter((t) => !t.denied).flatMap((t) => [
        { message: { content: [{ type: 'tool_use', name: 'Bash', id: t.id, input: { command: t.command } }] } },
        { message: { content: [{ type: 'tool_result', tool_use_id: t.id, content: t.output, is_error: t.failed }] } },
    ]).map((e) => JSON.stringify(e)).join('\n')
}

export function parseAgy(out) {
    const events = lines(out)
    const errors = []
    const malformed = events.filter((e) => !e).length
    const result = events.findLast((e) => e?.event === 'result')?.result
    const init = events.find((e) => e?.event === 'init')?.init
    const replies = events.filter((e) => e?.event === 'step_update' && e.step_update?.step_type === 'agent_response' && e.step_update.state === 'DONE').map((e) => e.step_update)
    // The result has the run's own total. A run that was cut off has none, so its replies are added up.
    const sum = (k) => (result?.usage ? [result] : replies).reduce((n, x) => n + Number(x.usage?.[k] || 0), 0)
    if (init?.permission_mode === 'always-proceed') errors.push('agy ran with every permission approved, so it was not held to the tool under test')
    if (!result) errors.push('missing terminal agy result event')
    else if (result.status !== 'SUCCESS') errors.push(`agy result status ${result.status}${result.error ? `: ${result.error}` : ''}`)
    if (malformed) errors.push(`${malformed} malformed stream line(s)`)
    const tools = agyTools(out)
    return {
        // num_turns counts the prompts it was given, always one here, so the model's replies are counted.
        turns: replies.length,
        // input_tokens leaves out cached tokens, as Claude Code's does. output_tokens already holds the thinking tokens.
        tokens: { input: sum('input_tokens'), output: sum('output_tokens'), cache_read: sum('cache_read_tokens'), cache_write: 0 },
        cost_usd: null,
        shell_executions: tools.filter((t) => !t.denied).length,
        shell_failures: tools.filter((t) => t.failed && !t.denied).length,
        shell_denied: tools.filter((t) => t.denied).length,
        instance_errors: tools.filter((t) => !t.denied && instanceFailed(t.output)).length,
        ...(errors.length ? { agent_error: errors.join('; ').slice(0, 1000) } : {}),
    }
}
