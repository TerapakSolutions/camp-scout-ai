/**
 * One startup step that must never stop the server. The setting checks (#126, #128) run in the
 * `server.listen` callback before the watcher starts; a throw there would escape the callback and
 * stop the whole process (Fable, Tier 2 review of #128). A failed step is logged once and skipped.
 */
const MAX_ERROR_CHARS = 200

export function runStartupStep(name: string, step: () => void): boolean {
  try {
    step()
    return true
  } catch (error) {
    const text = describe(error)
    const cut = text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text
    process.stderr.write(
      `[startup warn] ${JSON.stringify({ level: 'warning', reason: 'startup_step_failed', step: name, error: cut })}\n`,
    )
    return false
  }
}

function describe(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return '(unprintable thrown value)'
  }
}
