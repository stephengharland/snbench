// SNB_INSTALL_TOOLS=1 turns this on. Before an agent run it installs the adapter's tool at its latest version into
// ~/.cache/snbench/tools/<adapter>/, puts that first on PATH, and signs the tool in as SNB_USER, so a run tests @latest
// without a stale global. Off, the default, it is never called: nothing is installed, PATH is untouched and no tool's
// sign-in changes. jsn and sn sign in under config folders of their own there, never the user's saved profiles.
// Answers environment the agents need on top of their own.
import { execSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const NPM_PACKAGES = {
    jsn: '@jacebenson/jsn@latest',
    'now-sdk': '@servicenow/sdk@latest',
    snu: '@snutils/snu@latest',
    onlyflows: '@onlyflows/servicenow-mcp@latest',
}

export const toolDir = (adapterName, env = process.env) => join(env.HOME || homedir(), '.cache', 'snbench', 'tools', adapterName)

function ensureNpmTool(adapterName, env) {
    const pkg = NPM_PACKAGES[adapterName]
    if (!pkg) return
    const dir = toolDir(adapterName, env)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `snbench-tool-${adapterName}`, private: true }, null, 2))
    execSync(`npm install --no-audit --no-fund ${pkg}`, { cwd: dir, env, stdio: 'ignore', timeout: 300000 })
    const binDir = join(dir, 'node_modules', '.bin')
    // First on PATH, but after the adapter's lane wrapper when that leads, so v2 lanes still sign in through it.
    const parts = (env.PATH || '').split(':'), lead = parts[0]?.endsWith(`/adapters/${adapterName}/lane`) ? 1 : 0
    env.PATH = [...parts.slice(0, lead), binDir, ...parts.slice(lead)].join(':')
}

// signIn false installs only: the find track gives the tool an empty config folder on purpose, and v2 lanes sign in
// through lane_env and the adapter's lane wrapper.
export function installTools(adapter, { env = process.env, signIn = true } = {}) {
    const instance = (env.SNB_INSTANCE || '').replace(/\/+$/, '')
    const user = env.SNB_USER || ''
    const password = env.SNB_PASSWORD || ''

    ensureNpmTool(adapter.name, env)
    if (!signIn) return {}

    if (adapter.name === 'jsn') {
        const config = join(toolDir('jsn', env), 'config')
        mkdirSync(config, { recursive: true })
        const jenv = { ...env, XDG_CONFIG_HOME: config }
        if (!instance || !user) return { XDG_CONFIG_HOME: config }
        try {
            const raw = execSync('jsn auth status --json', { encoding: 'utf8', env: jenv, stdio: ['ignore', 'pipe', 'ignore'] })
            const parsed = JSON.parse(raw)
            const active = parsed?.data?.profiles?.find((p) => p.active || p.default)
            if (active?.verified) return { XDG_CONFIG_HOME: config }
        } catch {}

        const host = instance.replace(/^https?:\/\//, '').split('.')[0] || 'snbench'
        try { execSync(`jsn auth remove ${host} --yes --json`, { env: jenv, stdio: 'ignore' }) } catch {}
        execSync(`jsn auth login "${instance}" --name "${host}" --basic --make-default --json`, {
            env: { ...jenv, SN_USERNAME: user, SN_PASSWORD: password },
            stdio: 'ignore',
        })
        return { XDG_CONFIG_HOME: config }
    }

    if (adapter.name === 'now-sdk') {
        try {
            execSync('now-sdk --version', { env, stdio: 'ignore' })
        } catch {
            throw new Error('now-sdk is not available on PATH after on-demand install')
        }
        if (instance && user) {
            env.SN_SDK_NODE_ENV ||= 'SN_SDK_CI_INSTALL'
            env.SN_SDK_AUTH_TYPE ||= 'basic'
            env.SN_SDK_INSTANCE_URL ||= instance
            env.SN_SDK_USER ||= user
            env.SN_SDK_USER_PWD ||= password
        }
    }

    if (adapter.name === 'sn') {
        try {
            execSync('sn --version', { env, stdio: 'ignore' })
        } catch {
            throw new Error('sn (servicenow-cli) is not on PATH (install with: brew install tehubersheezy/sn/sn)')
        }
        // Like jsn, sn signs in under a config folder of its own here (SN_CONFIG_DIR), never the user's saved profiles.
        const config = join(toolDir('sn', env), 'config')
        mkdirSync(config, { recursive: true })
        const senv = { ...env, SN_CONFIG_DIR: config }
        if (instance && user) {
            try { execSync('sn profile remove snbench --yes', { env: senv, stdio: 'ignore' }) } catch {}
            execSync(`sn profile add snbench --instance "${instance}" --username "${user}" --auth basic --password-stdin`, {
                env: senv,
                input: `${password}\n`,
                stdio: ['pipe', 'ignore', 'ignore'],
            })
            execSync('sn profile use snbench', { env: senv, stdio: 'ignore' })
        }
        return { SN_CONFIG_DIR: config }
    }

    if (adapter.name === 'snu') {
        try {
            const out = execSync('snu context', { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
            const host = instance.replace(/^https?:\/\//, '')
            if (host && !out.includes(host)) {
                throw new Error(`snu browser bridge is not connected to ${host}. Open ${instance} in Chrome with SN Utils and run: snu serve --detach`)
            }
        } catch (e) {
            if (String(e.message || '').includes('snu browser bridge')) throw e
            throw new Error(`snu requires the SN Utils browser bridge. Open ${instance} in Chrome with SN Utils and run: snu serve --detach`)
        }
    }

    if (adapter.name === 'onlyflows') {
        try {
            execSync('servicenow-mcp --version', { env, stdio: 'ignore' })
        } catch {
            throw new Error('servicenow-mcp is not available on PATH after on-demand install')
        }
    }
    return {}
}
