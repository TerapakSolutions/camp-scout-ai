/**
 * Persistent AI audit log with configurable retention.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { resolveAuditLogMaxEntries, resolveAuditLogPath, resolveAuditLogRetentionDays } from './aiConfig.js'

export interface AuditLogEntry {
  timestamp: string
  endpoint: string
  requestId: string
  correlationId: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  latencyMs: number
  authenticatedCaller: string
  responseStatus: number
}

interface AppendAuditLogOptions {
  persist?: boolean
  filePath?: string
}

let inMemoryAuditLog: AuditLogEntry[] = []

/** @type {boolean} */
let loadedFromDisk = false

/** Lines in the audit file, as far as this process knows (read at load, then counted on append). */
let fileLineCount = 0

/** Keeps entries inside the retention window, then only the newest `resolveAuditLogMaxEntries()`. */
function trimEntries(entries: AuditLogEntry[]): AuditLogEntry[] {
  const cutoff = Date.now() - resolveAuditLogRetentionDays() * 24 * 60 * 60 * 1000
  const recent = entries.filter((record) => {
    const recordTime = Date.parse(record.timestamp)
    return Number.isFinite(recordTime) && recordTime >= cutoff
  })
  const maxEntries = resolveAuditLogMaxEntries()
  return recent.length > maxEntries ? recent.slice(-maxEntries) : recent
}

/**
 * Rewrites the audit file with only its own newest lines. It reads the file,
 * not memory, because memory also holds entries that were never meant for disk.
 */
function compactAuditLogFile(filePath: string): void {
  const lines = readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim().length > 0)
  const kept = lines.slice(-resolveAuditLogMaxEntries())
  writeFileSync(filePath, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf8')
  fileLineCount = kept.length
}

/**
 * @param {string} filePath
 */
function ensureAuditLogDirectory(filePath) {
  const dir = dirname(filePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

/**
 * Loads audit log from disk into memory.
 * @param {string} [filePath]
 */
export function loadAuditLogFromDisk(filePath = resolveAuditLogPath()) {
  if (loadedFromDisk) {
    return
  }

  loadedFromDisk = true

  if (!existsSync(filePath)) {
    return
  }

  try {
    const content = readFileSync(filePath, 'utf8')
    const lines = content.split('\n').filter((line) => line.trim().length > 0)
    fileLineCount = lines.length
    inMemoryAuditLog = trimEntries(lines.map((line) => JSON.parse(line)))
    if (fileLineCount > resolveAuditLogMaxEntries()) {
      compactAuditLogFile(filePath)
    }
  } catch {
    inMemoryAuditLog = []
  }
}

/**
 * Persists the in-memory audit log to disk.
 * @param {string} [filePath]
 */
export function persistAuditLogToDisk(filePath = resolveAuditLogPath()) {
  ensureAuditLogDirectory(filePath)
  const content = inMemoryAuditLog.map((entry) => JSON.stringify(entry)).join('\n')
  writeFileSync(filePath, content.length > 0 ? `${content}\n` : '', 'utf8')
}

/**
 * Appends an entry to the audit log.
 * @param {AuditLogEntry} entry
 * @param {{ persist?: boolean, filePath?: string }} [options]
 */
export function appendAuditLogEntry(entry: AuditLogEntry, options: AppendAuditLogOptions = {}) {
  loadAuditLogFromDisk(options.filePath)

  inMemoryAuditLog.push(entry)
  inMemoryAuditLog = trimEntries(inMemoryAuditLog)

  if (options.persist !== false) {
    try {
      const filePath = options.filePath ?? resolveAuditLogPath()
      ensureAuditLogDirectory(filePath)
      appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8')
      fileLineCount += 1
      // The file may reach twice the limit before it is cut back to the limit,
      // so the rewrite happens once per `limit` appends, not on every one.
      if (fileLineCount >= resolveAuditLogMaxEntries() * 2) {
        compactAuditLogFile(filePath)
      }
    } catch {
      // Audit log persistence failures should not break request handling.
    }
  }
}

/**
 * Returns the most recent audit log entries.
 * @param {number} [limit]
 * @returns {AuditLogEntry[]}
 */
export function queryRecentAuditLog(limit = 50) {
  loadAuditLogFromDisk()
  return inMemoryAuditLog.slice(-limit).reverse()
}

/**
 * Clears audit log state (for tests).
 * @param {string} [filePath]
 */
export function resetAuditLog(filePath = resolveAuditLogPath()) {
  inMemoryAuditLog = []
  loadedFromDisk = false
  fileLineCount = 0

  if (existsSync(filePath)) {
    try {
      unlinkSync(filePath)
    } catch {
      // Ignore cleanup failures in tests.
    }
  }
}

/**
 * @returns {number}
 */
export function getAuditLogCount() {
  loadAuditLogFromDisk()
  return inMemoryAuditLog.length
}

/**
 * Creates an audit entry from a request record.
 * @param {import('./aiUsageStore.js').AiRequestRecord} record
 * @returns {AuditLogEntry}
 */
export function auditEntryFromRecord(record) {
  return {
    timestamp: record.timestamp,
    endpoint: record.endpoint,
    requestId: record.requestId,
    correlationId: record.correlationId,
    provider: record.provider,
    model: record.model,
    inputTokens: record.promptTokenEstimate,
    outputTokens: record.completionTokens,
    latencyMs: record.latencyMs,
    authenticatedCaller: record.authenticatedUser,
    responseStatus: record.responseStatus,
  }
}
