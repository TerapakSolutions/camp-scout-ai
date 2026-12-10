/** @jest-environment node */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appendAuditLogEntry,
  getAuditLogCount,
  queryRecentAuditLog,
  resetAuditLog,
  type AuditLogEntry,
} from './aiAuditLog.js'
import { AI_AUDIT_LOG_MAX_ENTRIES_ENV, AI_AUDIT_LOG_PATH_ENV, resolveAuditLogMaxEntries } from './aiConfig.js'

// Field names are AuditLogEntry's own (what auditEntryFromRecord writes).
function entry(n: number): AuditLogEntry {
  return {
    timestamp: new Date(Date.now() - (1000 - n) * 1000).toISOString(),
    endpoint: '/api/ask',
    requestId: `req-${n}`,
    correlationId: `corr-${n}`,
    provider: 'fake',
    model: 'unknown',
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: 1,
    authenticatedCaller: 'bearer-token',
    responseStatus: 200,
  }
}

const fileLines = (path: string) => readFileSync(path, 'utf8').split('\n').filter((l) => l.trim().length > 0)
const ids = (lines: string[]) => lines.map((l) => JSON.parse(l).requestId)

describe('AI audit log size', () => {
  const prevPath = process.env[AI_AUDIT_LOG_PATH_ENV]
  const prevMax = process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV]
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'campscout-audit-'))
    path = join(dir, 'audit-log.jsonl')
    process.env[AI_AUDIT_LOG_PATH_ENV] = path
    process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV] = '5'
    resetAuditLog(path)
  })

  afterEach(() => {
    resetAuditLog(path)
    rmSync(dir, { recursive: true, force: true })
    if (prevPath === undefined) delete process.env[AI_AUDIT_LOG_PATH_ENV]
    else process.env[AI_AUDIT_LOG_PATH_ENV] = prevPath
    if (prevMax === undefined) delete process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV]
    else process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV] = prevMax
  })

  it('defaults to 10,000 entries and ignores a bad setting', () => {
    delete process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV]
    expect(resolveAuditLogMaxEntries()).toBe(10_000)
    process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV] = '0'
    expect(resolveAuditLogMaxEntries()).toBe(10_000)
    process.env[AI_AUDIT_LOG_MAX_ENTRIES_ENV] = 'lots'
    expect(resolveAuditLogMaxEntries()).toBe(10_000)
  })

  it('keeps only the newest entries in memory', () => {
    for (let n = 1; n <= 12; n += 1) appendAuditLogEntry(entry(n), { persist: false })

    expect(getAuditLogCount()).toBe(5)
    expect(queryRecentAuditLog(50).map((e) => e.requestId)).toEqual(['req-12', 'req-11', 'req-10', 'req-9', 'req-8'])
  })

  it('never lets the file pass twice the limit, and keeps the newest lines', () => {
    for (let n = 1; n <= 40; n += 1) {
      appendAuditLogEntry(entry(n))
      expect(fileLines(path).length).toBeLessThanOrEqual(10)
    }

    const kept = ids(fileLines(path))
    expect(kept[kept.length - 1]).toBe('req-40')
    expect(kept.length).toBeGreaterThanOrEqual(5)
    expect(kept).toEqual(kept.slice().sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))))
  })

  it('trims an oversized file when it is first read', () => {
    writeFileSync(path, `${Array.from({ length: 12 }, (_, i) => JSON.stringify(entry(i + 1))).join('\n')}\n`, 'utf8')

    expect(getAuditLogCount()).toBe(5)
    expect(ids(fileLines(path))).toEqual(['req-8', 'req-9', 'req-10', 'req-11', 'req-12'])
  })

  it('leaves a file under the limit untouched when it is first read', () => {
    const original = `${[1, 2, 3].map((n) => JSON.stringify(entry(n))).join('\n')}\n`
    writeFileSync(path, original, 'utf8')

    expect(getAuditLogCount()).toBe(3)
    expect(readFileSync(path, 'utf8')).toBe(original)
  })

  it('does not write memory-only entries to the file when it trims the file', () => {
    for (let n = 1; n <= 11; n += 1) {
      appendAuditLogEntry(entry(n))
      appendAuditLogEntry({ ...entry(n), requestId: `memory-only-${n}` }, { persist: false })
    }

    expect(fileLines(path).some((l) => l.includes('memory-only'))).toBe(false)
  })
})
