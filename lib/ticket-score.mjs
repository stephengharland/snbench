// Required gates describe the minimum usable result. Optional checks add weighted credit.
export function scoreTicket(checks, baseCredit) {
    if (!Number.isFinite(baseCredit) || baseCredit < 0 || baseCredit > 1) throw new Error('base credit must be between 0 and 1')
    if (!Array.isArray(checks) || !checks.some(c => c.required !== false)) throw new Error('ticket needs at least one required check')
    for (const c of checks) {
        if (typeof c.ok !== 'boolean') throw new Error('check ok must be boolean')
        if (c.required !== undefined && typeof c.required !== 'boolean') throw new Error('check required must be boolean')
        if (c.required === false && (!Number.isFinite(c.points) || c.points <= 0)) throw new Error('optional points must be positive')
    }
    const required_passed = checks.filter(c => c.required !== false).every(c => c.ok)
    const optional = checks.filter(c => c.required === false)
    const total = optional.reduce((sum,c)=>sum+c.points,0)
    const earned = optional.filter(c=>c.ok).reduce((sum,c)=>sum+c.points,0)
    const score = !required_passed ? 0 : total ? Math.round((baseCredit + (1-baseCredit)*earned/total)*100)/100 : 1
    return {score, required_passed, pass: score === 1}
}
