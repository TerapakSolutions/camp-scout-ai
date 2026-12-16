/** @jest-environment node */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { runStartupStep } from './startupStep.js'

/**
 * The startup setting checks (#126, #128) run in the `server.listen` callback, before the watcher
 * starts, with no guard. They don't throw today, but if one ever did, the throw would escape the
 * callback and stop the whole server, not just skip the check (Fable, Tier 2 review of #128).
 * A failed check must be logged and must not stop anything after it.
 */
describe('runStartupStep', () => {
  let stderr
  beforeEach(() => {
    stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => stderr.mockRestore())

  const lines = () =>
    stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[startup warn] '))
      .map((line) => JSON.parse(line.slice('[startup warn] '.length)))

  it('runs the step and says nothing when it works', () => {
    const step = jest.fn()

    expect(runStartupStep('request limit settings', step)).toBe(true)
    expect(step).toHaveBeenCalledTimes(1)
    expect(lines()).toEqual([])
  })

  it('logs a step that throws, and does not throw itself', () => {
    expect(() =>
      runStartupStep('AI spend limit settings', () => {
        throw new Error('boom')
      }),
    ).not.toThrow()

    expect(lines()).toEqual([
      { level: 'warning', reason: 'startup_step_failed', step: 'AI spend limit settings', error: 'boom' },
    ])
  })

  it('returns false for a step that throws, so the next step still runs', () => {
    const next = jest.fn()

    const ok = runStartupStep('first', () => {
      throw new Error('boom')
    })
    runStartupStep('second', next)

    expect(ok).toBe(false)
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('survives a thrown value that cannot be turned into text', () => {
    const hostile = {
      toString() {
        throw new Error('no text')
      },
    }

    expect(() =>
      runStartupStep('odd', () => {
        throw hostile
      }),
    ).not.toThrow()
    expect(lines()).toEqual([
      { level: 'warning', reason: 'startup_step_failed', step: 'odd', error: '(unprintable thrown value)' },
    ])
  })

  it('cuts a long message to 200 characters', () => {
    runStartupStep('long', () => {
      throw new Error('x'.repeat(500))
    })

    expect(lines()[0].error).toBe(`${'x'.repeat(200)}…`)
  })
})

describe('the production server', () => {
  const source = readFileSync(join(process.cwd(), 'server/production.mjs'), 'utf8')
  const listen = source.slice(source.indexOf('server.listen('))

  it('loads runStartupStep the way it loads the other server modules', () => {
    expect(source).toMatch(/const \{ runStartupStep \} = require\('\.\.\/src\/server\/startupStep\.ts'\)/)
  })

  it('runs each startup setting check inside runStartupStep, before the watcher starts', () => {
    expect(listen).toMatch(/runStartupStep\('request limit settings', \(\) => checkLimitSettingsAtStartup\(\)\)/)
    expect(listen).toMatch(/runStartupStep\('AI spend limit settings', \(\) => checkAiLimitSettingsAtStartup\(\)\)/)
    // No unguarded call left: every call to a check sits inside a runStartupStep arrow.
    const bare = listen.match(/^\s*check(Ai)?LimitSettingsAtStartup\(\)/gm) ?? []
    expect(bare).toEqual([])
    expect(listen.indexOf('runStartupStep(')).toBeLessThan(listen.indexOf('startWatchScheduler('))
  })
})
