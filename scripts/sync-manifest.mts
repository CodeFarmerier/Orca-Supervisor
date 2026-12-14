// Writes settings, the description and other display text into orca-plugin.json, bilingual
// (Chinese · English). Muyu's Settings page and plugin listing show manifest strings as they are
// and cannot follow Muyu's language; the panel shows the same texts in Muyu's language.
// Run: npm run sync-manifest
import { readFileSync, writeFileSync } from 'node:fs'
import { t } from '../src/i18n'
import { optionKey, SETTINGS } from '../src/settings-meta'

const file = new URL('../orca-plugin.json', import.meta.url)
const manifest = JSON.parse(readFileSync(file, 'utf8'))
const both = (key: string, sep = ' · ') => {
  const zh = t('zh', key)
  const en = t('en', key)
  return zh === en ? en : `${zh}${sep}${en}`
}

manifest.description = both('plugin.description', ' ')
manifest.contributes.panels[0].title = both('manifest.panel')
for (const command of manifest.contributes.commands) command.title = both(`manifest.cmd.${command.id}`)
manifest.contributes.settings = SETTINGS.map((s) => ({
  key: s.key,
  title: both(`set.${s.key}.title`),
  description: both(`set.${s.key}.desc`, ' '),
  type: s.type,
  default: s.default,
  ...(s.minimum !== undefined ? { minimum: s.minimum } : {}),
  ...(s.maximum !== undefined ? { maximum: s.maximum } : {}),
  ...(s.enum ? { enum: s.enum, enumLabels: s.enum.map((v) => both(optionKey(s.key, v))) } : {}),
  ...(s.placeholder ? { placeholder: s.placeholder } : {})
}))
writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
console.log(`orca-plugin.json: ${manifest.contributes.settings.length} settings, description, panel and command titles written`)
