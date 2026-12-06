import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveModelPricing, fetchCostBasis, computeListCost, applyCostProvenance } from '../lib/pricing.mjs'

const CATALOG = {
    opencode: {
        models: {
            'deepseek-v4.1-flash': {
                cost: { input: 0.12, output: 0.48, cache_read: 0.0024 },
            },
            'mimo-v2.6-flash-latest': {
                cost: { input: 0.1, output: 0.4, cache_read: 0.01, cache_write: 0.05 },
            },
        },
    },
}

test('free-tier run yields cost_usd 0 and list_cost_usd > 0 with matching cost_basis', () => {
    const basis = resolveModelPricing(CATALOG, 'opencode/deepseek-v4.1-flash-free', { fetchedAt: '2026-11-30' })
    assert.deepEqual(basis, {
        source: 'models.dev',
        priced_as: 'opencode/deepseek-v4.1-flash',
        rates_per_million: { input: 0.12, output: 0.48, cache_read: 0.0024 },
        fetched_at: '2026-11-30',
        kind: 'list_price_counterfactual',
        note: 'run used the free tier; reasoning billed at output rate; cache_write rate absent',
    })

    const attempt = {
        task: 'get-by-number',
        cost_usd: 0.0,
        tokens: { input: 1000, output: 400, reasoning: 100, cache_read: 1250, cache_write: 0 },
    }
    applyCostProvenance(attempt, basis)
    assert.equal(attempt.cost_usd, 0.0)
    assert.ok(attempt.list_cost_usd > 0)
})

test('tokens x rates_per_million equals list_cost_usd within 1e-9 (reasoning billed at output rate)', () => {
    const basis = resolveModelPricing(CATALOG, 'opencode/deepseek-v4.1-flash-free', { fetchedAt: '2026-11-30' })
    const tokens = { input: 1000, output: 400, reasoning: 100, cache_read: 1250, cache_write: 0 }
    const expected = (1000 * 0.12 + (400 + 100) * 0.48 + 1250 * 0.0024) / 1_000_000
    const actual = computeListCost(tokens, basis.rates_per_million)
    assert.ok(Math.abs(actual - expected) <= 1e-9, `expected ${expected}, got ${actual}`)

    // Also verifies -latest fallback
    const latestBasis = resolveModelPricing(CATALOG, 'opencode/mimo-v2.6-flash-free', { fetchedAt: '2026-11-30' })
    assert.equal(latestBasis.priced_as, 'opencode/mimo-v2.6-flash-latest')
    assert.doesNotMatch(latestBasis.note, /cache_write rate absent/)
})

test('reported positive cost_usd always wins and suppresses list_cost_usd', () => {
    const basis = resolveModelPricing(CATALOG, 'opencode/deepseek-v4.1-flash', { fetchedAt: '2026-11-30' })
    const attempt = {
        task: 'get-by-number',
        cost_usd: 0.0042,
        tokens: { input: 1000, output: 400, reasoning: 0, cache_read: 0, cache_write: 0 },
    }
    applyCostProvenance(attempt, basis)
    assert.equal(attempt.cost_usd, 0.0042)
    assert.equal('list_cost_usd' in attempt, false)
})

test('unresolvable model emits neither cost_basis nor list_cost_usd, not a zero', async () => {
    const basis = await fetchCostBasis('local/unknown-model-free', {
        fetchImpl: async () => ({ ok: true, json: async () => CATALOG }),
    })
    assert.equal(basis, null)

    const attempt = {
        task: 'get-by-number',
        cost_usd: 0.0,
        tokens: { input: 1000, output: 400, reasoning: 0, cache_read: 0, cache_write: 0 },
    }
    applyCostProvenance(attempt, basis)
    assert.equal('list_cost_usd' in attempt, false)
})
