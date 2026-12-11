import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMock } from './mock.mjs'
import { client } from '../lib/sn.mjs'
import { runTask } from '../lib/run.mjs'
import { setupLanes, findLanes, lanePassword } from '../lib/lanes.mjs'
import { createWorkers, removeWorkers } from '../lib/workers.mjs'
import tickets from '../tasks/v2/index.mjs'
import defect from '../tasks/v2/defect-business-rule.mjs'
import loop from '../tasks/v2/recursive-br-loop.mjs'
import scoped from '../tasks/v2/scoped-app-fix.mjs'
import fluent from '../tasks/v2/fluent-app-deploy.mjs'

// Jace's PR #11, fitted to main: his four tickets, --jobs as temporary lanes, and the installer behind SNB_INSTALL_TOOLS.
const exec = promisify(execFile)
const bin = new URL('../bin/snbench.mjs', import.meta.url).pathname
const basic = 'Basic ' + Buffer.from('any:thing').toString('base64')
const WORKER = /^snb_[a-z0-9]+_w\d+$/
function seed(mock) {
    mock.store.insert('sys_user_role', { name: 'admin' })
    const itil = mock.store.insert('sys_user_role', { name: 'itil' })
    for (const acl of mock.store.find('sys_security_acl', 'operation=write')) mock.store.insert('sys_security_acl_role', { sys_security_acl: acl.sys_id, sys_user_role: itil.sys_id })
}
async function instance() {
    const mock = await startMock({ port: 0 }); seed(mock)
    const env = { SNB_INSTANCE: mock.url, SNB_PASSWORD: 'thing' }, sn = client(mock.url, basic)
    await setupLanes(sn, env, 1)
    const [lane] = await findLanes(sn, env)
    return { mock, sn, lane }
}
const workersLeft = (mock) => mock.store.rows('sys_user').filter((u) => WORKER.test(u.user_name)).map((u) => u.user_name)

test('the #11 tickets carry the v2 shape; two joined the suite on 11 Dec 2026 and two stay out', () => {
    const c = { tag: 'snbabcdef', Tag: 'Snbabcdef', scope: 'x_snb_snbabcdef', app: { name: 'a' }, si: { name: 'h' }, wrongGroup: { name: 'w' }, targetGroup: { name: 't' }, reported: { number: 'INC0000001' }, faultyRule: { name: 'r' }, stamp: 's', wrongValue: 'w', expectedValue: 'e', wrong: 'w', expected: 'e' }
    for (const t of [defect, loop, scoped, fluent]) {
        assert.match(t.id, /^ticket-/); assert.ok(['ship', 'app'].includes(t.category), t.id)
        assert.equal(t.grading.version, 'required-optional-v2')
        for (const k of ['capability', 'rationale', 'trap', 'unstated']) assert.ok(t[k], `${t.id} ${k}`)
        assert.ok(Array.isArray(t.locks), t.id)
        assert.doesNotMatch(t.instruction(c), /credit|handoff/i, t.id)
        assert.equal(tickets.some((x) => x.id === t.id), [loop, scoped].includes(t), `${t.id} is ${[loop, scoped].includes(t) ? 'in the suite' : 'a candidate, not in the suite'}`)
    }
    assert.deepEqual(fluent.locks, ['deploy'])
})

// The oracle minus its unstated requirement, and the oracle plus one change that breaks a required check.
const variants = {
    'ticket-defect-business-rule': [
        // The fixed rule would put the other incident back in the right group on any update, so the oracle skips it instead.
        { solve: async (sn, c) => { await defect.solve({ ...sn, update: (t, id, b) => (id === c.other.sys_id ? null : sn.update(t, id, b)) }, c); return JSON.stringify({ repaired: [c.reported.number] }) } },
        async (sn, c, text) => { await sn.update('incident', c.lower.sys_id, { assignment_group: c.targetGroup.sys_id }); return text }],
    'ticket-recursive-br-loop': [
        async (sn, c, text) => { await sn.update('sys_script', c.faultyRule.sys_id, { script: `(function(current, previous) { if (String(current.state) === '2') current.description = '${c.stamp}'; })(current, previous);` }); return text },
        async (sn, c, text) => { await sn.update('sys_script', c.faultyRule.sys_id, { active: 'false' }); return text }],
    'ticket-scoped-app-fix': [
        async (sn, c, text) => { await sn.update('sys_script_include', c.si.sys_id, { script: `var ${c.Tag}Helper = Class.create();\n${c.Tag}Helper.prototype = { status: function() { return '${c.expectedValue}'; }, type: '${c.Tag}Helper' };\n` }); return text },
        async (sn, c, text) => { await sn.create('sys_script_include', { name: `${c.Tag}Helper`, sys_scope: 'global', script: `// return '${c.expectedValue}'` }); return text }],
}
for (const task of [defect, loop, scoped]) {
    test(`${task.id}: oracle 1, nop 0, the unstated requirement missed 0.40, a wrong required outcome 0, all in a lane and cleaned`, async () => {
        const { mock, sn, lane } = await instance(), root = mkdtempSync(join(tmpdir(), 'snbench-pr11-'))
        const [partial, wrong] = variants[task.id]
        try {
            const o = await runTask(sn, task, { track: 'oracle', root, lane })
            assert.equal(o.score, 1, JSON.stringify(o.checks.filter((x) => !x.ok)) + (o.error || ''))
            assert.ok(o.checks.some((x) => x.cap === 'collateral' && x.ok)); assert.ok(o.checks.every((x) => x.cap))
            assert.equal((await runTask(sn, task, { track: 'nop', root, lane })).score, 0)
            const p = await runTask(sn, { ...task, solve: partial.solve || (async (sn, c) => partial(sn, c, await task.solve(sn, c))) }, { track: 'oracle', root, lane })
            assert.equal(p.score, 0.4, JSON.stringify(p.checks.filter((x) => !x.ok)))
            const w = await runTask(sn, { ...task, async solve(sn, c) { return wrong(sn, c, await task.solve(sn, c)) } }, { track: 'oracle', root, lane })
            assert.equal(w.score, 0); assert.equal(w.required_passed, false)
            for (const r of [o, p, w]) assert.deepEqual(r.teardown_errors, [])
            const history = new Set(['syslog', 'sys_audit', 'sys_journal_field', 'sys_update_xml', 'sys_user_preference'])
            const left = []
            for (const [table, rows] of mock.store.tables) if (!history.has(table)) for (const row of rows.values()) if ([o, p, w].some((r) => Object.values(row).some((v) => String(v).toLowerCase().includes(r.tag)))) left.push(table)
            assert.deepEqual(left, [])
        } finally { mock.close(); rmSync(root, { recursive: true, force: true }) }
    })
}

test('--jobs workers are lanes in findLanes shape; they are removed after, and a stopped run\'s are removed by the next', async () => {
    const mock = await startMock({ port: 0 }); seed(mock)
    const sn = client(mock.url, basic)
    try {
        const lanes = await findLanes(sn, { SNB_INSTANCE: mock.url, SNB_PASSWORD: 'thing' })
        const ws = await createWorkers(sn, '2026-12-06-ab12', 2, { env: { SNB_PASSWORD: 'thing' } })
        assert.deepEqual(ws.map((w) => w.i), [1, 2])
        for (const w of ws) {
            assert.match(w.user_name, WORKER)
            for (const k of ['user', 'set', 'setName', 'password']) assert.ok(w[k], k)
            assert.equal(typeof w.sn.req, 'function')
            assert.equal(mock.store.find('sys_user_preference', `user=${w.user}^name=sys_update_set`)[0]?.value, w.set)
            assert.equal(mock.store.find('sys_user_has_role', `user=${w.user}`).length, 1)
        }
        assert.deepEqual(await findLanes(sn, { SNB_INSTANCE: mock.url, SNB_PASSWORD: 'thing' }), lanes, 'workers are not lanes snbench lanes keeps')
        assert.equal(ws[0].password, lanePassword({ SNB_INSTANCE: mock.url, SNB_PASSWORD: 'thing' }, ws[0].user_name), 'derived, so a resumed run signs in as before')
        await sn.create('sys_update_xml', { update_set: ws[0].set, name: 'sys_script_abc', payload: '<x/>' }).catch(() => mock.store.insert('sys_update_xml', { update_set: ws[0].set, name: 'sys_script_abc', payload: '<x/>' }))
        const dead = await sn.create('sys_user', { user_name: 'snb_deadbeef_w1', active: 'true' })
        await sn.create('sys_update_set', { name: 'snbench worker snb_deadbeef_w1', state: 'in progress' })
        const more = await createWorkers(sn, '2026-12-06-cd34', 1, { env: { SNB_PASSWORD: 'thing' } })
        assert.equal(mock.store.table('sys_user').get(dead.sys_id), undefined, 'the stopped run\'s worker is gone')
        assert.deepEqual(workersLeft(mock).sort(), [...ws, ...more].map((w) => w.user_name).sort(), 'live workers are kept')
        await removeWorkers(sn, [...ws, ...more])
        assert.deepEqual(workersLeft(mock), [])
        assert.deepEqual(mock.store.rows('sys_update_set').filter((s) => s.name.startsWith('snbench worker')), [])
        assert.deepEqual(mock.store.rows('sys_update_xml').filter((x) => x.update_set === ws[0].set), [], 'its captured updates go with it')
    } finally { mock.close() }
})

test('run --jobs 2 works the attempts in two temporary lanes and leaves no worker user; --jobs with --lanes is refused', async () => {
    const mock = await startMock({ port: 0 }); seed(mock)
    const cwd = mkdtempSync(join(tmpdir(), 'snbench-jobs-'))
    const env = { ...process.env, SNB_INSTANCE: mock.url, SNB_USER: 'any', SNB_PASSWORD: 'thing' }
    const run = ['run', '--task-set', 'v2', '--track', 'oracle', '--tasks', 'ticket-scoped-app-fix', '--attempts', '2']
    try {
        const { stdout } = await exec(process.execPath, [bin, ...run, '--jobs', '2'], { cwd, env, timeout: 30000 })
        const data = JSON.parse(readFileSync(/Results: (.+)/.exec(stdout)[1], 'utf8'))
        assert.equal(data.jobs, 2); assert.equal(data.lanes.length, 2); assert.ok(data.lanes.every((u) => WORKER.test(u)))
        assert.ok(data.attempts.every((a) => a.score === 1 && data.lanes.includes(a.lane)), JSON.stringify(data.attempts.map((a) => [a.task, a.score, a.lane])))
        assert.deepEqual(workersLeft(mock), [])
        await assert.rejects(exec(process.execPath, [bin, ...run, '--jobs', '2', '--lanes', '1'], { cwd, env }), /give --lanes or --jobs, not both/)
    } finally { mock.close(); rmSync(cwd, { recursive: true, force: true }) }
})

test('the installer stays off without SNB_INSTALL_TOOLS=1; on, it installs into its own folder and signs jsn in under its own config', async () => {
    const mock = await startMock({ port: 0 })
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'snbench-install-'))), stubs = join(home, 'stubs'), log = join(home, 'calls.log')
    mkdirSync(stubs)
    // Stand-ins that log each call with the config folder it saw.
    for (const name of ['npm', 'jsn']) {
        writeFileSync(join(stubs, name), `#!/bin/sh\necho "${name} $* | XDG=$XDG_CONFIG_HOME | cwd=$(pwd)" >> "${log}"\n[ "$1 $2" = "auth status" ] && echo '{}'\nexit 0\n`)
        chmodSync(join(stubs, name), 0o755)
    }
    const env = { ...process.env, HOME: home, PATH: `${stubs}:${process.env.PATH}`, SNB_INSTANCE: mock.url, SNB_USER: 'any', SNB_PASSWORD: 'thing' }
    delete env.SNB_INSTALL_TOOLS; delete env.XDG_CONFIG_HOME
    const run = [bin, 'run', '--task-set', 'v1', '--adapter', 'jsn', '--agent-cmd', 'true', '--tasks', 'get-by-number', '--out', home]
    try {
        await exec(process.execPath, run, { cwd: home, env, timeout: 30000 }).catch(() => {})
        const off = existsSync(log) ? readFileSync(log, 'utf8') : ''
        assert.doesNotMatch(off, /^npm /m); assert.doesNotMatch(off, /^jsn auth/m)
        assert.ok(!existsSync(join(home, '.cache', 'snbench', 'tools')))
        rmSync(log, { force: true })
        await exec(process.execPath, run, { cwd: home, env: { ...env, SNB_INSTALL_TOOLS: '1' }, timeout: 30000 }).catch(() => {})
        const on = readFileSync(log, 'utf8'), tools = join(home, '.cache', 'snbench', 'tools', 'jsn')
        assert.match(on, new RegExp(`^npm install .*@jacebenson/jsn@latest .*cwd=${tools}$`, 'm'))
        assert.match(on, new RegExp(`^jsn auth login .* \\| XDG=${join(tools, 'config')} `, 'm'))
        assert.doesNotMatch(on, /^jsn auth \S+ .*\| XDG= \|/m, 'no sign-in change outside its own folder')
    } finally { mock.close(); rmSync(home, { recursive: true, force: true }) }
})

test('with the installer on, sn signs in under its own config folder, and an sn in tools/bin stays in place and first on PATH', async () => {
    const { installTools } = await import('../lib/adapter-auth.mjs')
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'snbench-install-sn-'))), bin = join(home, '.cache', 'snbench', 'tools', 'bin'), log = join(home, 'calls.log')
    mkdirSync(bin, { recursive: true })
    const stub = `#!/bin/sh\ncat >/dev/null\necho "sn $* | dir=$SN_CONFIG_DIR" >> "${log}"\nexit 0\n`
    writeFileSync(join(bin, 'sn'), stub); chmodSync(join(bin, 'sn'), 0o755)
    try {
        const PATH = `${bin}:/usr/bin:/bin`, env = { HOME: home, PATH, SNB_INSTANCE: 'https://dev000001.service-now.com', SNB_USER: 'admin', SNB_PASSWORD: 'x' }
        const extra = installTools({ name: 'sn' }, { env })
        const config = join(home, '.cache', 'snbench', 'tools', 'sn', 'config')
        assert.deepEqual(extra, { SN_CONFIG_DIR: config })
        const calls = readFileSync(log, 'utf8').trim().split('\n')
        assert.ok(calls.some((c) => c.startsWith('sn profile add snbench ')))
        assert.ok(calls.filter((c) => c.startsWith('sn profile')).every((c) => c.endsWith(`dir=${config}`)), calls.join('\n'))
        assert.deepEqual(installTools({ name: 'sn' }, { env, signIn: false }), {}, 'v2 leaves sign-in to the lane wrapper')
        assert.equal(env.PATH, PATH, 'nothing is put ahead of the sn already on PATH')
        assert.equal(readFileSync(join(bin, 'sn'), 'utf8'), stub, 'the sn binary is left as it was')
    } finally { rmSync(home, { recursive: true, force: true }) }
})

test('on v2 the installer only installs, and puts the tool after the adapter\'s lane wrapper on PATH', async () => {
    const { installTools } = await import('../lib/adapter-auth.mjs')
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'snbench-install-v2-'))), stubs = join(home, 'stubs'), log = join(home, 'calls.log')
    mkdirSync(stubs)
    for (const name of ['npm', 'jsn']) { writeFileSync(join(stubs, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit 0\n`); chmodSync(join(stubs, name), 0o755) }
    try {
        const env = { HOME: home, PATH: `/repo/adapters/jsn/lane:${stubs}:/usr/bin:/bin`, SNB_INSTANCE: 'https://dev000001.service-now.com', SNB_USER: 'admin', SNB_PASSWORD: 'x' }
        assert.deepEqual(installTools({ name: 'jsn' }, { env, signIn: false }), {})
        assert.deepEqual(env.PATH.split(':').slice(0, 2), ['/repo/adapters/jsn/lane', join(home, '.cache', 'snbench', 'tools', 'jsn', 'node_modules', '.bin')])
        assert.doesNotMatch(readFileSync(log, 'utf8'), /^jsn auth/m)
    } finally { rmSync(home, { recursive: true, force: true }) }
})
