/** @jest-environment node */
import {
  ALERT_MIN_INTERVAL_MS,
  PROVIDER_PAUSE_MS,
  SILENT_FAILURES_BEFORE_PAUSE,
  __resetProviderRefusalForTests,
  isProviderPaused,
  noteProviderResult,
  setProviderRefusalAlert,
} from './providerRefusal.js'

const NOW = Date.parse('2026-12-11T17:00:00Z')

describe('providerRefusal', () => {
  let alerts: string[]
  let errorSpy: jest.SpyInstance
  const deps = () => ({ alert: async (message: string) => void alerts.push(message) })

  beforeEach(() => {
    alerts = []
    __resetProviderRefusalForTests()
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => errorSpy.mockRestore())

  it('is not paused to begin with', () => {
    expect(isProviderPaused('recgov', NOW)).toBe(false)
  })

  it.each([403, 429])('pauses the platform for everyone after a %s, whoever saw it', (status) => {
    noteProviderResult('recgov', { ok: false, status }, 'page', NOW, deps())
    expect(isProviderPaused('recgov', NOW)).toBe(true)
    expect(isProviderPaused('recgov', NOW + PROVIDER_PAUSE_MS - 1)).toBe(true)
    expect(isProviderPaused('recgov', NOW + PROVIDER_PAUSE_MS)).toBe(false)
    // Another platform is not affected.
    expect(isProviderPaused('flybook', NOW)).toBe(false)
  })

  it.each([404, 500, 503])('does not pause for an ordinary %s', (status) => {
    noteProviderResult('recgov', { ok: false, status }, 'watcher', NOW, deps())
    expect(isProviderPaused('recgov', NOW)).toBe(false)
    expect(alerts).toHaveLength(0)
  })

  it('alerts once when a pause starts, naming the platform, the status and who saw it', () => {
    noteProviderResult('recgov', { ok: false, status: 403 }, 'watcher', NOW, deps())
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('Recreation.gov')
    expect(alerts[0]).toContain('403')
    expect(alerts[0]).toContain('watcher')
    expect(String(errorSpy.mock.calls[0][0])).toContain('"msg":"upstream_refused_pausing"')
  })

  it('does not alert again for refusals that arrive during the pause, or soon after', () => {
    noteProviderResult('recgov', { ok: false, status: 403 }, 'page', NOW, deps())
    for (let i = 1; i <= 19; i += 1) {
      noteProviderResult('recgov', { ok: false, status: 403 }, 'page', NOW + i * 100, deps())
    }
    noteProviderResult('recgov', { ok: false, status: 403 }, 'watcher', NOW + PROVIDER_PAUSE_MS + 1, deps())
    expect(alerts).toHaveLength(1)
    // ...but each refusal re-arms the pause.
    expect(isProviderPaused('recgov', NOW + PROVIDER_PAUSE_MS + 2)).toBe(true)
  })

  it('alerts again once the quiet interval has passed', () => {
    noteProviderResult('recgov', { ok: false, status: 403 }, 'page', NOW, deps())
    noteProviderResult('recgov', { ok: false, status: 403 }, 'page', NOW + ALERT_MIN_INTERVAL_MS, deps())
    expect(alerts).toHaveLength(2)
  })

  describe('a refusal that carries no status (a dropped connection, or a challenge page)', () => {
    const silent = { ok: false, status: undefined }

    it('pauses after several in a row', () => {
      for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE - 1; i += 1) {
        noteProviderResult('recgov', silent, 'page', NOW + i, deps())
      }
      expect(isProviderPaused('recgov', NOW + 10)).toBe(false)
      noteProviderResult('recgov', silent, 'page', NOW + 10, deps())
      expect(isProviderPaused('recgov', NOW + 11)).toBe(true)
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toContain('no answer')
    })

    it('starts counting again after a success', () => {
      for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE - 1; i += 1) {
        noteProviderResult('recgov', silent, 'page', NOW + i, deps())
      }
      noteProviderResult('recgov', { ok: true, status: 200 }, 'watcher', NOW + 5, deps())
      noteProviderResult('recgov', silent, 'page', NOW + 6, deps())
      expect(isProviderPaused('recgov', NOW + 7)).toBe(false)
    })

    it('treats status 0 the same as no status', () => {
      for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE; i += 1) {
        noteProviderResult('recgov', { ok: false, status: 0 }, 'page', NOW + i, deps())
      }
      expect(isProviderPaused('recgov', NOW + 10)).toBe(true)
    })
  })

  it('logs EVERY pause that starts, even when the alert is held back', () => {
    const pauseLines = () =>
      errorSpy.mock.calls.filter((call) => String(call[0]).includes('"msg":"upstream_refused_pausing"'))
    noteProviderResult('recgov', { ok: false, status: 403 }, 'page', NOW, deps())
    // A second pause, after the first has ended but inside the alert's quiet interval.
    noteProviderResult('recgov', { ok: false, status: 429 }, 'watcher', NOW + PROVIDER_PAUSE_MS + 1, deps())
    expect(alerts).toHaveLength(1)
    expect(pauseLines()).toHaveLength(2)
    // A refusal that lands while already paused is not a new pause.
    noteProviderResult('recgov', { ok: false, status: 429 }, 'watcher', NOW + PROVIDER_PAUSE_MS + 2, deps())
    expect(pauseLines()).toHaveLength(2)
  })

  it('an ordinary answer with a status restarts the count of silent failures', () => {
    const silent = { ok: false, status: undefined }
    for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE - 1; i += 1) {
      noteProviderResult('recgov', silent, 'watcher', NOW + i, deps())
    }
    noteProviderResult('recgov', { ok: false, status: 500 }, 'watcher', NOW + 5, deps())
    noteProviderResult('recgov', silent, 'watcher', NOW + 6, deps())
    expect(isProviderPaused('recgov', NOW + 7)).toBe(false)
  })

  it('starts the count of silent failures again after a pause', () => {
    const silent = { ok: false, status: undefined }
    for (let i = 0; i < SILENT_FAILURES_BEFORE_PAUSE; i += 1) {
      noteProviderResult('recgov', silent, 'watcher', NOW + i, deps())
    }
    const after = NOW + PROVIDER_PAUSE_MS + 10
    expect(isProviderPaused('recgov', after)).toBe(false)
    noteProviderResult('recgov', silent, 'watcher', after, deps())
    expect(isProviderPaused('recgov', after + 1)).toBe(false)
  })

  it('survives an alert that throws', () => {
    const broken = { alert: async () => Promise.reject(new Error('pushover down')) }
    expect(() => noteProviderResult('recgov', { ok: false, status: 403 }, 'page', NOW, broken)).not.toThrow()
    expect(isProviderPaused('recgov', NOW)).toBe(true)
  })
})

describe('the owner alert is wired up at startup', () => {
  // Assert on the code's shape: an alert nobody registered is the same as no alert.
  const source = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../../../server/production.mjs'),
    'utf8',
  ) as string

  it('registers a Pushover alert for a refusal', () => {
    expect(source).toMatch(/setProviderRefusalAlert\(\(message\) => sendPushover\(message/)
  })

  it('uses the registered alert when the caller passes none', () => {
    const sent: string[] = []
    __resetProviderRefusalForTests()
    setProviderRefusalAlert((message) => void sent.push(message))
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {})
    noteProviderResult('recgov', { ok: false, status: 429 }, 'watcher', NOW)
    spy.mockRestore()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('429')
  })
})
