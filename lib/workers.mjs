// --jobs N on v2: N temporary lanes, made for one run and removed when it ends, however it ends. Each has the shape
// findLanes gives a lane (its own admin user and update set, and a client signed in as that user), so the locks, drain
// and every ticket's checks treat it as one, and SNB_USER still seeds and grades. A run that is killed leaves its
// workers behind; the next --jobs run on this machine removes them first. Live workers are held with the lanes' lock.
import { client } from './sn.mjs'
import { deleteWhere } from './fixtures.mjs'
import { laneRoles, makeLane, holdLane, releaseLane, lanePassword } from './lanes.mjs'

const WORKER = /^snb_[a-z0-9]+_w\d+$/
const setName = (user_name) => `snbench worker ${user_name}`

// Passwords are derived like the lanes', so a resumed run, which keeps its run id and lane folders, signs in as before.
export async function createWorkers(sn, runId, count, { log = () => {}, env = process.env } = {}) {
    for (const u of await sn.query('sys_user', 'user_nameSTARTSWITHsnb_', { fields: 'sys_id,user_name' })) {
        if (!WORKER.test(u.user_name) || !holdLane({ user_name: u.user_name, sn })) continue
        log(`  removing ${u.user_name}, left by a run that stopped`)
        await removeWorker(sn, { user: u.sys_id, user_name: u.user_name, sn })
    }
    const roles = await laneRoles(sn)
    const slug = String(runId).replace(/[^a-z0-9]/gi, '').slice(-8).toLowerCase()
    const workers = []
    try {
        for (let i = 1; i <= count; i++) {
            const user_name = `snb_${slug}_w${i}`, password = lanePassword({ ...env, SNB_INSTANCE: sn.instance }, user_name)
            if (!holdLane({ user_name, sn })) throw new Error(`${user_name} is held by another run`)
            const lane = await makeLane(sn, { i, user_name, password, setName: setName(user_name), last_name: `worker ${i}`, roles })
            workers.push({ ...lane, password, sn: client(sn.instance, 'Basic ' + Buffer.from(`${user_name}:${password}`).toString('base64')) })
            await workers.at(-1).sn.req('GET', '/api/now/table/sys_user?sysparm_limit=1&sysparm_fields=sys_id')
        }
    } catch (e) {
        await removeWorkers(sn, workers, { log })
        throw new Error(`Could not make the --jobs workers: ${e.message}`)
    }
    log(`  made ${workers.length} temporary lane users for --jobs: ${workers.map((w) => w.user_name).join(', ')}`)
    return workers
}

async function removeWorker(sn, w) {
    try {
        await deleteWhere(sn, 'sys_user_has_role', `user=${w.user}^inherited=false`)
        await deleteWhere(sn, 'sys_user_preference', `user=${w.user}`)
        for (const set of await sn.query('sys_update_set', `name=${setName(w.user_name)}`, { fields: 'sys_id' })) {
            await deleteWhere(sn, 'sys_update_xml', `update_set=${set.sys_id}`)
            await sn.del('sys_update_set', set.sys_id)
        }
        await sn.del('sys_user', w.user)
    } finally {
        releaseLane(w)
    }
}

export async function removeWorkers(sn, workers, { log = () => {} } = {}) {
    for (const w of workers || []) await removeWorker(sn, w).catch((e) => log(`  could not remove ${w.user_name} (the next --jobs run tries again): ${e.message}`))
}
