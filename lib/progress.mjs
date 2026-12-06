// Presentation only: execution, retries, timing and grading stay in the runner.
export function outputRate(record) {
    const tokens = record?.tokens?.output
    const seconds = record?.agent_seconds
    return Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(seconds) && seconds > 0
        ? `${(tokens / seconds).toFixed(1)} avg t/s` : '— avg t/s'
}

export function progressTable(tasks, attempts = 1) {
    const total = tasks.length * attempts
    const width = Math.max(4, ...tasks.map(t => t.id.length))
    const indexWidth = String(total).length * 2 + 1
    const prefix = (task, attempt) => {
        const index = tasks.findIndex(t => t.id === task.id) * attempts + attempt
        return `${`${index}/${total}`.padStart(indexWidth)} | ${task.id.padEnd(width)} | ${String(attempt).padStart(7)} | `
    }
    return {
        header: `${'#'.padStart(indexWidth)} | ${'Test'.padEnd(width)} | Attempt | Status`,
        start: (task, attempt, label = '') => `${prefix(task, attempt)}RUNNING${label}`,
        result: (task, attempt, outcome, seconds, cost, label = '', rate) => `${prefix(task, attempt)}${outcome}${label} (${seconds}s${cost != null ? `, $${cost.toFixed(4)}` : ''}${rate ? `, ${rate}` : ''})`,
    }
}

// Only TTY output is rewritten. Logs get complete lines without control codes.
// Rate is reported after the attempt from usage / agent wall time, not decode speed.
export function progressDisplay(table, { stream = process.stdout, now = Date.now,
    schedule = setInterval, cancel = clearInterval } = {}) {
    let active = null
    let timer = null
    const line = text => stream.write(text + '\n')
    const erase = () => stream.write('\r\x1b[2K')
    const draw = () => {
        if (!active || !stream.isTTY) return
        erase()
        // Keep the live row on one physical line so carriage return is safe.
        const text = `${table.start(active.task, active.attempt, active.label)} (${((now() - active.started) / 1000).toFixed(1)}s, — avg t/s)`
        const columns = stream.columns || 120
        stream.write(text.slice(0, Math.max(1, columns - 1)))
    }
    const stopTimer = () => { if (timer !== null) cancel(timer); timer = null }
    return {
        header() { line(table.header) },
        begin(task, attempt, label = '') {
            stopTimer()
            active = { task, attempt, label, started: now() }
            if (stream.isTTY) {
                draw()
                timer = schedule(draw, 250)
                timer?.unref?.()
            } else line(table.start(task, attempt, label))
        },
        note(text) {
            if (active && stream.isTTY) erase()
            line(text)
            draw()
        },
        finish(task, attempt, outcome, record, label = '') {
            stopTimer()
            if (active && stream.isTTY) erase()
            active = null
            line(table.result(task, attempt, outcome, record.seconds, record.cost_usd, label, outputRate(record)))
        },
        close() {
            stopTimer()
            if (active && stream.isTTY) { erase(); line('Attempt interrupted; no result displayed.') }
            active = null
        },
    }
}
