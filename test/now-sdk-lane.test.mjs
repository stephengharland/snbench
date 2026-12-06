import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentEnv } from '../lib/agents.mjs'

// adapters/now-sdk: lane_env runs now-sdk in its CI mode with the lane user's basic credentials, which its credential
// provider takes before any stored alias (@servicenow/sdk-cli 4.11.2, dist/auth/index.js credentialProvider).
const root = new URL('..', import.meta.url).pathname
const adapter = JSON.parse(readFileSync(join(root, 'adapters/now-sdk/adapter.json'), 'utf8'))

test('now-sdk in a lane signs in as the lane user in CI mode, over whatever SN_SDK_* the run itself carries', () => {
    const vals = { SNB_INSTANCE: 'https://dev000001.service-now.com', SNB_USER: 'snb_lane3', SNB_PASSWORD: 'Snb-secret-7x!', LANE_DIR: '/tmp/lane-3' }
    // As bin/snbench.mjs laneAgent fills it.
    const lane = Object.fromEntries(Object.entries(adapter.lane_env).map(([k, v]) => [k, String(v).replace(/\{(SNB_[A-Z_]+|LANE_DIR)\}/g, (_, n) => vals[n] ?? '')]))
    assert.deepEqual(lane, { SN_SDK_NODE_ENV: 'SN_SDK_CI_INSTALL', SN_SDK_AUTH_TYPE: 'basic', SN_SDK_INSTANCE_URL: vals.SNB_INSTANCE, SN_SDK_USER: 'snb_lane3', SN_SDK_USER_PWD: 'Snb-secret-7x!' })
    const saved = { ...process.env }
    try {
        Object.assign(process.env, { SN_SDK_NODE_ENV: 'SN_SDK_CI_INSTALL', SN_SDK_USER: 'admin', SN_SDK_USER_PWD: 'admin-secret' })
        const env = { ...agentEnv(adapter, vals), ...lane }
        assert.equal(env.SN_SDK_USER, 'snb_lane3'); assert.equal(env.SN_SDK_USER_PWD, 'Snb-secret-7x!')
    } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved) }
    assert.match(adapter.setup, /CI mode/)
})
