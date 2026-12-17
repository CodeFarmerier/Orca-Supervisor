// Muyu Supervisor: reviews orchestration workers' changes while they work and reports to the
// coordinator. Muyu transpiles this file when it loads; there is no build step.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { Supervisor } from './supervisor'

let supervisor: Supervisor | undefined

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const s = new Supervisor(orca)
  supervisor = s
  orca.panels.handle('supervisor.state', () => s.snapshot())
  orca.panels.handle('supervisor.models', () => s.models())
  orca.panels.handle('supervisor.forget', ({ id }) => s.forget(id))
  orca.panels.handle('supervisor.reviewNow', ({ id }) => s.reviewNow(id))
  orca.panels.handle('supervisor.locale', ({ locale }) => s.setLocale(locale))
  orca.panels.handle('supervisor.lessons.delete', ({ id }) => s.deleteLesson(id))
  orca.panels.handle('supervisor.metrics.reset', () => s.resetMetrics())
  orca.commands.register('status', () => s.summary())
  orca.commands.register('toggle', async () => {
    const { enabled } = (await orca.settings.get()) as { enabled?: boolean }
    await orca.settings.set('enabled', enabled === false)
    return s.text(enabled === false ? 'cmd.resumed' : 'cmd.paused')
  })
  await s.start()
}

export function deactivate(): void {
  supervisor?.stop()
}
