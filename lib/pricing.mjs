// Cost provenance: resolves list pricing from models.dev and computes counterfactual list_cost_usd.
// Never guesses: if a model cannot be resolved, returns null so neither list_cost_usd nor cost_basis is emitted.

const MODELS_DEV_URL = 'https://models.dev/api.json'

function extractRates(entry) {
    const c = entry?.cost
    if (!c || typeof c.input !== 'number' || typeof c.output !== 'number') return null
    const rates = { input: c.input, output: c.output }
    if (typeof c.cache_read === 'number') rates.cache_read = c.cache_read
    if (typeof c.cache_write === 'number') rates.cache_write = c.cache_write
    return rates
}

export function resolveModelPricing(catalog, modelSpec, { fetchedAt = new Date().toISOString().slice(0, 10) } = {}) {
    if (!catalog || typeof catalog !== 'object' || !modelSpec || typeof modelSpec !== 'string') return null
    const clean = modelSpec.split('#')[0].trim()
    const slash = clean.indexOf('/')
    if (slash <= 0 || slash === clean.length - 1) return null

    const provider = clean.slice(0, slash)
    const rawModel = clean.slice(slash + 1)
    const models = catalog[provider]?.models
    if (!models || typeof models !== 'object') return null

    const isFree = rawModel.endsWith('-free')
    const base = isFree ? rawModel.slice(0, -'-free'.length) : rawModel
    const candidates = isFree ? [base, `${base}-latest`] : [base, `${base}-latest`]

    for (const candidate of candidates) {
        const rates = extractRates(models[candidate])
        if (!rates) continue
        const notes = []
        if (isFree) notes.push('run used the free tier')
        notes.push('reasoning billed at output rate')
        if (rates.cache_write === undefined) notes.push('cache_write rate absent')
        return {
            source: 'models.dev',
            priced_as: `${provider}/${candidate}`,
            rates_per_million: rates,
            fetched_at: fetchedAt,
            kind: 'list_price_counterfactual',
            note: notes.join('; '),
        }
    }
    return null
}

export async function fetchCostBasis(modelSpec, { fetchImpl = fetch, url = MODELS_DEV_URL, fetchedAt = new Date().toISOString().slice(0, 10) } = {}) {
    if (!modelSpec || !String(modelSpec).includes('/')) return null
    try {
        const r = await fetchImpl(url, { signal: AbortSignal.timeout(10000) })
        if (!r?.ok) return null
        const catalog = await r.json()
        return resolveModelPricing(catalog, modelSpec, { fetchedAt })
    } catch {
        return null
    }
}

export function computeListCost(tokens, rates) {
    if (!tokens || !rates) return null
    const input = Number(tokens.input || 0)
    const output = Number(tokens.output || 0)
    const reasoning = Number(tokens.reasoning || 0)
    const cacheRead = Number(tokens.cache_read || 0)
    const cacheWrite = Number(tokens.cache_write || 0)

    const total =
        (input * rates.input +
            (output + reasoning) * rates.output +
            cacheRead * (rates.cache_read || 0) +
            cacheWrite * (rates.cache_write || 0)) / 1_000_000

    return Number.isFinite(total) ? total : null
}

// Rule 1: Reported positive cost always wins (no list_cost_usd emitted).
// When cost_usd is 0 or null (e.g. free tier) and costBasis resolved, emit list_cost_usd.
export function applyCostProvenance(attempt, costBasis) {
    if (!attempt || !costBasis?.rates_per_million) return attempt
    if (typeof attempt.cost_usd === 'number' && attempt.cost_usd > 0) return attempt
    const listCost = computeListCost(attempt.tokens, costBasis.rates_per_million)
    if (listCost !== null && listCost > 0) {
        attempt.list_cost_usd = listCost
    }
    return attempt
}
