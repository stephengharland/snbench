import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// adapters/sn: lane_env points SN_CONFIG_DIR at the lane's folder, and the lane wrapper stores the lane user's profile there.
const root = new URL('..', import.meta.url).pathname
const adapter = JSON.parse(readFileSync(join(root, 'adapters/sn/adapter.json'), 'utf8'))
const wrapper = join(root, 'adapters/sn/lane/sn')

test('sn signs in as the lane user from a profile in the lane\'s own folder, stored once, with the password on stdin', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'snbench-sn-lane-'))), bin = join(dir, 'bin'), log = join(dir, 'calls.log'), laneDir = join(dir, 'lane-2')
    mkdirSync(bin); mkdirSync(laneDir)
    // A stand-in sn: logs each call with its config folder and any stdin, and writes config.toml as profile add and use would.
    writeFileSync(join(bin, 'sn'), `#!/bin/sh\nin=""; [ "$1 $2" = "profile add" ] && in=$(cat)\necho "sn $* | dir=$SN_CONFIG_DIR | stdin=$in | lane_user=$SNB_LANE_USER | lane_password=$SNB_LANE_PASSWORD" >> "${log}"\n[ "$1 $2" = "profile add" ] && echo '[profiles.lane]' >> "$SN_CONFIG_DIR/config.toml"\n[ "$1 $2" = "profile use" ] && echo 'default_profile = "lane"' >> "$SN_CONFIG_DIR/config.toml"\nexit 0\n`)
    chmodSync(join(bin, 'sn'), 0o755)
    // The values the run fills in per lane (bin/snbench.mjs laneAgent).
    const vals = { SNB_INSTANCE: 'https://dev000001.service-now.com', SNB_USER: 'snb_lane2', SNB_PASSWORD: 'Snb-secret-7x!', LANE_DIR: laneDir }
    const lane = Object.fromEntries(Object.entries(adapter.lane_env).map(([k, v]) => [k, String(v).replace(/\{(SNB_[A-Z_]+|LANE_DIR)\}/g, (_, n) => vals[n] ?? '')]))
    assert.equal(lane.SN_CONFIG_DIR, join(laneDir, 'sn'))
    const env = { PATH: `${join(root, 'adapters/sn/lane')}:${bin}:/usr/bin:/bin`, ...lane }
    try {
        execFileSync(wrapper, ['get', 'me'], { env }); execFileSync(wrapper, ['table', 'list', 'incident'], { env })
        const calls = readFileSync(log, 'utf8').trim().split('\n')
        assert.equal(calls.length, 4, calls.join('\n'))
        assert.match(calls[0], new RegExp(`^sn profile add lane --instance ${vals.SNB_INSTANCE} --username snb_lane2 --auth basic --password-stdin \\| dir=${lane.SN_CONFIG_DIR} \\| stdin=Snb-secret-7x! `))
        assert.match(calls[1], /^sn profile use lane /)
        assert.match(calls[2], new RegExp(`^sn get me \\| dir=${lane.SN_CONFIG_DIR} \\| stdin= \\| lane_user= \\| lane_password=$`))
        assert.match(calls[3], /^sn table list incident .*lane_user= \| lane_password=$/, 'stored once; the credentials are not passed on')
        assert.ok(calls.every((c) => !/Snb-secret-7x!/.test(c.split('|')[0])), 'the password never appears in an argument')
    } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('sn in a lane with no wrapper finds no profile, rather than falling back to your own', () => {
    assert.match(adapter.lane_env.SN_CONFIG_DIR, /^\{LANE_DIR\}\//)
    assert.match(adapter.setup, /adapters\/sn\/lane first on PATH/)
})
