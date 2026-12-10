/** @jest-environment node */
import {
  MAX_TRACKED_IPS,
  buildRequestRecord,
  getEndpointMonitoring,
  getTrackedIpCount,
  getUsageSummary,
  recordAiRequest,
  resetAiUsageStore,
} from './aiUsageStore.js'

// A refused request, as askRoute records it: no provider, no tokens, not budgeted
// (so these tests never touch the budget table).
function refusedRequestFrom(clientIp: string) {
  return buildRequestRecord({
    endpoint: '/api/ask',
    requestId: `req-${clientIp}`,
    correlationId: `corr-${clientIp}`,
    provider: 'none',
    latencyMs: 1,
    clientIp,
    responseStatus: 401,
    countsTowardBudget: false,
  })
}

const busiest = () => getEndpointMonitoring().busiestIps

describe('per-IP request counts', () => {
  beforeEach(() => {
    resetAiUsageStore()
  })

  afterAll(() => {
    resetAiUsageStore()
  })

  it('counts requests per IP and lists the busiest first', () => {
    for (let i = 0; i < 3; i += 1) recordAiRequest(refusedRequestFrom('203.0.113.7'))
    recordAiRequest(refusedRequestFrom('203.0.113.8'))

    expect(busiest()).toEqual([
      { ip: '203.0.113.7', count: 3 },
      { ip: '203.0.113.8', count: 1 },
    ])
    expect(getTrackedIpCount()).toBe(2)
  })

  it('never tracks more than the maximum number of IPs, however many distinct ones arrive', () => {
    for (let i = 0; i < MAX_TRACKED_IPS * 3; i += 1) {
      recordAiRequest(refusedRequestFrom(`ip-${i}`))
      if (getTrackedIpCount() > MAX_TRACKED_IPS) {
        throw new Error(`tracked ${getTrackedIpCount()} IPs after ${i + 1} requests`)
      }
    }

    expect(getTrackedIpCount()).toBeLessThanOrEqual(MAX_TRACKED_IPS)
    expect(getTrackedIpCount()).toBeGreaterThan(0)
  })

  it('keeps the busiest IPs and their counts when it drops entries', () => {
    for (let i = 0; i < 50; i += 1) recordAiRequest(refusedRequestFrom('busy-a'))
    for (let i = 0; i < 20; i += 1) recordAiRequest(refusedRequestFrom('busy-b'))

    for (let i = 0; i < MAX_TRACKED_IPS * 3; i += 1) recordAiRequest(refusedRequestFrom(`one-off-${i}`))

    expect(busiest().slice(0, 2)).toEqual([
      { ip: 'busy-a', count: 50 },
      { ip: 'busy-b', count: 20 },
    ])
  })

  it('keeps counting an IP that is already tracked when the table is full', () => {
    recordAiRequest(refusedRequestFrom('regular'))
    recordAiRequest(refusedRequestFrom('regular'))
    for (let i = 0; i < MAX_TRACKED_IPS * 2; i += 1) recordAiRequest(refusedRequestFrom(`one-off-${i}`))

    recordAiRequest(refusedRequestFrom('regular'))

    expect(busiest()[0]).toEqual({ ip: 'regular', count: 3 })
  })

  it('does not change the request totals when it drops entries', () => {
    const total = MAX_TRACKED_IPS * 2 + 7
    for (let i = 0; i < total; i += 1) recordAiRequest(refusedRequestFrom(`ip-${i}`))

    expect(getUsageSummary().totalRequests).toBe(total)
    expect(getEndpointMonitoring().responses401).toBe(total)
  })
})
