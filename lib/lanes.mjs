import { createHmac } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { client } from './sn.mjs'
import { deleteWhere } from './fixtures.mjs'

// A lane is one ServiceNow user that one attempt at a time acts as. The selected update set and
// scope belong to the user, so attempts in different lanes cannot capture each other's changes.
export const laneUser = (i) => `snb_lane${i}`
export const laneSetName = (i) => `snbench lane ${i}`

// Lane passwords are derived from a secret the harness already holds, so nothing new is stored.
export function lanePassword(env, user) {
    const secret = env.SNB_LANE_SECRET || env.SNB_PASSWORD || env.SNB_CLIENT_SECRET
    if (!secret) throw new Error('Set SNB_LANE_SECRET (or SNB_PASSWORD) so the lane passwords can be derived')
    const instance = (env.SNB_INSTANCE || '').replace(/\/+$/, '')
    return `Snb-${createHmac('sha256', secret).update(`${instance}|${user}`).digest('base64url').slice(0, 20)}-7x!`
}

// The roles every lane user holds: admin, and where it exists the role newer releases want before they take basic auth on REST.
export async function laneRoles(sn) {
    const admin = await sn.one('sys_user_role', 'name=admin', { fields: 'sys_id' })
    if (!admin) throw new Error('The instance has no admin role')
    const basic = await sn.one('sys_user_role', 'name=snc_basic_auth_api_access', { fields: 'sys_id' })
    return [admin, basic].filter(Boolean)
}

// Makes or repairs one lane: an active user with the roles, and its own update set in Global, selected.
export async function makeLane(sn, { i, user_name, password, setName, last_name, roles }) {
    const body = { user_name, first_name: 'snbench', last_name, active: 'true', locked_out: 'false', password_needs_reset: 'false', web_service_access_only: 'false', user_password: password }
    const found = await sn.one('sys_user', `user_name=${user_name}`, { fields: 'sys_id' })
    // The password is only hashed when it arrives as a display value.
    const user = found
        ? (await sn.req('PATCH', `/api/now/table/sys_user/${found.sys_id}?sysparm_input_display_value=true&sysparm_exclude_reference_link=true`, body)).result
        : (await sn.req('POST', '/api/now/table/sys_user?sysparm_input_display_value=true&sysparm_exclude_reference_link=true', body)).result
    for (const role of roles) if (!(await sn.one('sys_user_has_role', `user=${user.sys_id}^role=${role.sys_id}^inherited!=true`, { fields: 'sys_id' }))) await sn.create('sys_user_has_role', { user: user.sys_id, role: role.sys_id })
    const set = (await sn.one('sys_update_set', `name=${setName}^application=global^state=in progress`, { fields: 'sys_id' })) || (await sn.create('sys_update_set', { name: setName, application: 'global', state: 'in progress', description: 'snbench: the update set this lane user works in unless a ticket names another' }))
    await selectSet(sn, user.sys_id, set.sys_id)
    return { i, user: user.sys_id, user_name, set: set.sys_id, setName }
}

// Makes or repairs lanes 1..count.
export async function setupLanes(sn, env, count) {
    const roles = await laneRoles(sn)
    const lanes = []
    for (let i = 1; i <= count; i++) lanes.push(await makeLane(sn, { i, user_name: laneUser(i), password: lanePassword(env, laneUser(i)), setName: laneSetName(i), last_name: `lane ${i}`, roles }))
    return lanes
}

// The update set the lane user's picker names, read as the user in a new session: what a tool that signs in now sees.
export async function pickedSet(laneSn) {
    const current = (await laneSn.req('GET', '/api/now/ui/concoursepicker/updateset'))?.result?.current
    if (!current?.sysId) throw new Error(`The update set picker named no current set (${JSON.stringify(current)})`)
    return { sys_id: current.sysId, name: String(current.name || '').replace(/ \[[^\]]*\]$/, '') }
}

// Selects an update set as the lane user through the picker, as a tool does, so the platform saves it for the user's
// later sessions, in Global too. The picker refuses the set already current, so that is read first.
export async function pickSet(laneSn, id) {
    if ((await pickedSet(laneSn)).sys_id === id) return
    await laneSn.req('PUT', '/api/now/ui/concoursepicker/updateset', { sysId: id })
    const now = await pickedSet(laneSn)
    if (now.sys_id !== id) throw new Error(`The update set picker did not take ${id}: it names "${now.name}"`)
}

// Puts the lane user back in Global on its own update set, through the picker. A Table API write to the preference
// reaches only sessions that start after it, and leaves Global's remembered set (updateSetForScopeglobal) behind.
export async function resetLane(sn, lane) {
    await deleteWhere(sn, 'sys_user_preference', `user=${lane.user}^name=apps.current_app`)
    await pickSet(lane.sn, lane.set)
    // When the lane set is already current the picker is not sent, so Global's remembered set may still name the last
    // attempt's set, which a switch back to Global would bring back. Tool sessions start after this, so the row reaches them.
    const kept = await sn.one('sys_user_preference', `user=${lane.user}^name=updateSetForScopeglobal`, { fields: 'sys_id,value' })
    if (kept && kept.value !== lane.set) await sn.update('sys_user_preference', kept.sys_id, { value: lane.set })
}

// An attempt starts only when the lane user's picker names the lane's own set.
export async function laneReady(lane) {
    const now = await pickedSet(lane.sn)
    if (now.sys_id !== lane.set) throw new Error(`the lane user's update set picker names "${now.name}", not "${lane.setName}", so the attempt was not started`)
}

export async function selectSet(sn, user, id) {
    const pref = await sn.one('sys_user_preference', `user=${user}^name=sys_update_set`, { fields: 'sys_id,value' })
    if (pref) {
        if (pref.value !== id) await sn.update('sys_user_preference', pref.sys_id, { value: id })
    } else await sn.create('sys_user_preference', { user, name: 'sys_update_set', value: id })
}

// The lanes on the instance, as setupLanes made them, each with a client signed in as its user.
export async function findLanes(sn, env) {
    const users = await sn.query('sys_user', 'user_nameSTARTSWITHsnb_lane^active=true', { fields: 'sys_id,user_name' })
    const lanes = []
    for (const u of users) {
        const i = Number(u.user_name.slice('snb_lane'.length))
        if (!Number.isInteger(i) || i < 1) continue
        const set = await sn.one('sys_update_set', `name=${laneSetName(i)}^application=global^state=in progress`, { fields: 'sys_id' })
        if (!set) continue
        const password = lanePassword(env, u.user_name)
        lanes.push({ i, user: u.sys_id, user_name: u.user_name, set: set.sys_id, setName: laneSetName(i), password, sn: client(sn.instance, 'Basic ' + Buffer.from(`${u.user_name}:${password}`).toString('base64')) })
    }
    return lanes.sort((a, b) => a.i - b.i)
}

// A lane is held by one run on this machine at a time, for the whole run. The lock names the
// holding process, so a crashed run's lanes come free as soon as another run looks.
const laneLock = (lane) => join(tmpdir(), `snbench-lane-${new URL(lane.sn.instance).host}-${lane.user_name}.lock`)
export const alive = (pid) => {
    try {
        process.kill(pid, 0)
        return true
    } catch (e) {
        return e.code === 'EPERM'
    }
}
export function holdLane(lane) {
    const dir = laneLock(lane)
    try {
        mkdirSync(dir)
    } catch (e) {
        if (e.code !== 'EEXIST') throw e
        let pid = 0
        try {
            pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
        } catch {
            // Made but not yet written by its holder: give it a minute.
            try {
                if (Date.now() - statSync(dir).mtimeMs < 60000) return false
            } catch {
                return false
            }
        }
        if (pid && alive(pid)) return false
        rmSync(dir, { recursive: true, force: true })
        try {
            mkdirSync(dir)
        } catch {
            return false
        }
    }
    writeFileSync(join(dir, 'pid'), String(process.pid))
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
    return true
}
export const releaseLane = (lane) => rmSync(laneLock(lane), { recursive: true, force: true })

// Takes up to count free lanes, waiting while none is free.
export async function takeLanes(lanes, count, { wait = 5000, log = () => {} } = {}) {
    for (let n = 0; ; n++) {
        const held = []
        for (const lane of lanes) if (held.length < count && holdLane(lane)) held.push(lane)
        if (held.length) return held
        if (n % 60 === 0) log(`  every lane is held by another run on this machine, waiting`)
        await new Promise((r) => setTimeout(r, wait))
    }
}
