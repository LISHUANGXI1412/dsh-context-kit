/**
 * 用户平面预设（user-plane presets）的阈值注入。
 *
 * 背景：`$DSH_HOME/.agent-presets/<id>/agent.cordis.yml` 里的预设由第三方插件
 * （例如 dsh-purge 的 `unrestricted`）在启动时通过 `agentPresets.register()` 注册，
 * 它们**不来自** app.asar 里的 shipped preset，因此 profile 的 `cordis.patch.yml`
 * 托管块永远覆盖不到它们——写进补丁也只能给 `preset-<id>` 行用，而那个 id 根本没人挂载。
 *
 * 这里换一条路：直接改预设文件本身，往 `compaction-basic` 行里插入/对齐 config 键。
 * 规则照旧：只插入缺失的键，已有键值不同就报冲突（不静默覆盖用户手写的值）；
 * 写入前备份，内容是纯文本行操作，不解析整份 YAML。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { shortSha, yamlScalar } from './tuner.mjs'

export const AGENT_PRESET_DIR = '.agent-presets'
export const PRESET_FILE = 'agent.cordis.yml'
export const PLUGIN_ID = 'compaction-basic'

const indentOf = (line) => line.match(/^\s*/)[0].length
const isBlank = (line) => line.trim() === ''

export function userPresetRoot(home) {
  return join(home || join(homedir(), '.dsh'), AGENT_PRESET_DIR)
}

/** 扫描用户预设目录：id → { presetId, file, text, sha }。读不到就跳过，不抛错。 */
export function discoverUserPresets(home) {
  const root = userPresetRoot(home)
  const found = new Map()
  if (!existsSync(root)) return found
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = join(root, entry.name, PRESET_FILE)
    if (!existsSync(file)) continue
    try {
      const text = readFileSync(file, 'utf8')
      found.set(entry.name, { presetId: entry.name, file, text, sha: shortSha(text) })
    } catch {
      /* 读失败当作不存在 */
    }
  }
  return found
}

/** 找 `- id: compaction-basic` 这一整行块的区间。 */
export function findCompactionRow(lines, pluginId = PLUGIN_ID) {
  const pattern = new RegExp(`^\\s*-\\s+id:\\s*${pluginId}\\s*$`)
  const start = lines.findIndex((line) => pattern.test(line))
  if (start < 0) return null
  const rowIndent = indentOf(lines[start])
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isBlank(lines[i])) continue
    if (indentOf(lines[i]) <= rowIndent) {
      end = i
      break
    }
  }
  return { start, end, rowIndent, childIndent: rowIndent + 2 }
}

const CONFIG_KEY_RE = /^([A-Za-z0-9_.-]+):\s*(.*)$/

/**
 * 生成“把阈值写进某个用户预设”的计划。
 * @returns {{changed:boolean, applied:boolean, text:string, inserted:Array<string>,
 *            conflicts:Array<{key:string, current:string, wanted:string}>, reason?:string}}
 */
export function planUserPreset({ presetId = '', text, knobs = {} }) {
  const source = String(text ?? '')
  const unchanged = (reason) => ({ changed: false, applied: false, text: source, inserted: [], conflicts: [], reason })
  const lines = source.split(/\r?\n/)
  const row = findCompactionRow(lines)
  if (!row) return unchanged(`预设 "${presetId}" 里找不到 ${PLUGIN_ID} 行`)

  const desired = [
    ['auto', knobs.auto !== false],
    ['thresholdRatio', Number(knobs.thresholdRatio)],
    ['retainRatio', Number(knobs.retainRatio)],
  ].filter(([, value]) => (typeof value === 'number' ? Number.isFinite(value) : true))
  if (desired.some(([key, value]) => key !== 'auto' && !(typeof value === 'number'))) {
    return unchanged('阈值必须是有限数字')
  }

  const { start, end, childIndent } = row
  let configIdx = -1
  for (let i = start + 1; i < end; i += 1) {
    if (/^\s*config:\s*$/.test(lines[i])) {
      configIdx = i
      break
    }
  }

  const inserted = []
  const conflicts = []
  const pad = (depth) => ' '.repeat(depth)

  if (configIdx < 0) {
    // 没有 config：在 name 行（或行首）后面补一段 config。
    const doc = [`${pad(childIndent)}config:`]
    for (const [key, value] of desired) {
      doc.push(`${pad(childIndent + 2)}${key}: ${yamlScalar(value)}`)
      inserted.push(key)
    }
    let at = start + 1
    for (let i = start + 1; i < end; i += 1) {
      if (/^\s*name:/.test(lines[i])) {
        at = i + 1
        break
      }
      if (!isBlank(lines[i]) && indentOf(lines[i]) <= childIndent) break
    }
    const next = [...lines.slice(0, at), ...doc, ...lines.slice(at)]
    return {
      changed: true,
      applied: true,
      text: next.join('\n'),
      inserted,
      conflicts: [],
    }
  }

  const configIndent = indentOf(lines[configIdx])
  const keyIndent = configIndent + 2
  const existing = new Map()
  let last = configIdx
  for (let i = configIdx + 1; i < end; i += 1) {
    if (isBlank(lines[i])) continue
    if (indentOf(lines[i]) < keyIndent) break
    last = i
    if (indentOf(lines[i]) !== keyIndent) continue
    const match = CONFIG_KEY_RE.exec(lines[i].slice(keyIndent))
    if (match) existing.set(match[1], { index: i, raw: match[2].trim() })
  }

  const additions = []
  for (const [key, value] of desired) {
    const current = existing.get(key)
    if (!current) {
      additions.push(`${pad(keyIndent)}${key}: ${yamlScalar(value)}`)
      inserted.push(key)
      continue
    }
    const wanted = yamlScalar(value)
    const same =
      current.raw === wanted ||
      (key === 'auto'
        ? ['true', 'false'].includes(current.raw) && current.raw === wanted
        : Number(current.raw) === Number(value))
    if (!same) conflicts.push({ key, current: current.raw, wanted })
  }

  if (additions.length === 0) {
    return {
      changed: false,
      applied: conflicts.length === 0,
      text: source,
      inserted: [],
      conflicts,
      reason: conflicts.length > 0 ? '预设里已有的阈值与 settings.json 不一致' : undefined,
    }
  }

  const next = [...lines.slice(0, last + 1), ...additions, ...lines.slice(last + 1)]
  return { changed: true, applied: true, text: next.join('\n'), inserted, conflicts }
}

/** 备份 + 原子写。备份放在 <profile>/dsh-context-kit/backups/。 */
export function writeUserPreset({ file, text, profileDir, presetId }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let backup = null
  const backupDir = join(profileDir, 'dsh-context-kit', 'backups')
  mkdirSync(backupDir, { recursive: true })
  try {
    backup = join(backupDir, `user-preset-${presetId}-${stamp}.yml`)
    copyFileSync(file, backup)
  } catch {
    backup = null
  }
  const temp = `${file}.dsh-context-kit.tmp`
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, file)
  return { changed: true, path: file, backup }
}
