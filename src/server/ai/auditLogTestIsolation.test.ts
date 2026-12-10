/** @jest-environment node */
import { appendFileSync } from 'node:fs'

import { appendAuditLogEntry, getAuditLogCount, resetAuditLog } from './aiAuditLog.js'

// Jest runs test files in parallel workers. They all used ONE audit file
// (/tmp/camp-scout-ai-test-audit.jsonl), and the audit log reads its file the
// first time it is used after a reset. So an entry written by another worker
// in that gap showed up here: a test expecting 1 entry saw 2 (main, 2026-12-10).
const SHARED_PATH_ALL_WORKERS_USED = '/tmp/camp-scout-ai-test-audit.jsonl'

const entry = (requestId: string) => ({
  timestamp: new Date().toISOString(),
  endpoint: '/api/ask',
  requestId,
  correlationId: requestId,
  provider: 'fake',
  model: 'unknown',
  inputTokens: 0,
  outputTokens: 0,
  latencyMs: 1,
  authenticatedCaller: 'bearer-token',
  responseStatus: 200,
})

describe('audit log in tests', () => {
  afterEach(() => {
    resetAuditLog()
    resetAuditLog(SHARED_PATH_ALL_WORKERS_USED)
  })

  it('uses a file of its own per Jest worker', () => {
    expect(process.env.AI_AUDIT_LOG_PATH).toContain(`-${process.env.JEST_WORKER_ID}.jsonl`)
  })

  it('does not pick up an entry another worker wrote between a reset and the first use', () => {
    resetAuditLog()
    // What another worker did: append to the path every worker shared.
    appendFileSync(SHARED_PATH_ALL_WORKERS_USED, `${JSON.stringify(entry('from-another-worker'))}\n`, 'utf8')

    appendAuditLogEntry(entry('mine'), { persist: false })

    expect(getAuditLogCount()).toBe(1)
  })
})
