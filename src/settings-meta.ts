// Every setting, defined once. The panel builds its settings form from this list in Muyu's
// language; `npm run sync-manifest` writes it into orca-plugin.json (contributes.settings) with
// bilingual text, because Muyu's Settings page shows manifest strings as they are.
export type SettingMeta = {
  key: string
  type: 'boolean' | 'integer' | 'string'
  default: boolean | number | string
  minimum?: number
  maximum?: number
  /** Allowed values; option labels are `set.<key>.opt.<value>` (or `opt.default` for ''). */
  enum?: string[]
  placeholder?: string
}

const efforts = ['', 'low', 'medium', 'high', 'xhigh', 'max']

export const SETTINGS: SettingMeta[] = [
  { key: 'enabled', type: 'boolean', default: true },
  { key: 'workerAgent', type: 'string', default: 'dsh', placeholder: 'dsh' },
  { key: 'workerModel', type: 'string', default: '', placeholder: 'gpt-6.2-astra' },
  { key: 'workerEffort', type: 'string', default: '', enum: efforts },
  { key: 'supervisorAgent', type: 'string', default: '', placeholder: 'codex' },
  { key: 'supervisorModel', type: 'string', default: '', placeholder: 'gpt-6.2-astra' },
  { key: 'supervisorEffort', type: 'string', default: '', enum: efforts },
  { key: 'reviewIntervalSeconds', type: 'integer', default: 60, minimum: 15, maximum: 3600 },
  { key: 'maxRounds', type: 'integer', default: 3, minimum: 1, maximum: 10 },
  { key: 'stallMinutes', type: 'integer', default: 10, minimum: 1, maximum: 240 },
  { key: 'checkTimeoutMinutes', type: 'integer', default: 10, minimum: 1, maximum: 120 },
  { key: 'notifications', type: 'boolean', default: true }
]

/** Translation key of an option label. */
export const optionKey = (key: string, value: string) => (value === '' ? 'opt.default' : `set.${key}.opt.${value}`)
