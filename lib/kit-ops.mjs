/**
 * dsh-context-kit 的操作层：
 * 把 settings.json、插件 config、profile 补丁与上游 preset 串成一个对象，
 * Host 工具（preset_tuner）、Settings 面板的 RPC 服务、CLI 都走这里。
 *
 * 路径解析是惰性的：只写 settings.json（面板保存、CLI set）时不需要 app。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { commitSync, planSync } from './tuner/sync.mjs'
import {
  findForeignRows,
  parseManagedBlocks,
  resolveAppSources,
  resolveProfileDir,
  spliceBlocks,
  writePatchFile,
  PATCH_FILE,
} from './tuner/tuner.mjs'
import { readSettings, setCompaction, writeSettings } from './settings.mjs'
import { loadReportAsync } from './usage.mjs'
import { discoverUserPresets, planUserPreset, writeUserPreset, AGENT_PRESET_DIR } from './tuner/user-presets.mjs'

const KNOB_DEFAULTS = { auto: true, thresholdRatio: 0.5, retainRatio: 0.16 }
const CONTEXT_DEFAULTS = { contextWindow: 1048576, maxOutputTokens: 256000, headroomTokens: 65536 }

const text = (value, fallback = '') => (typeof value === 'string' && value.trim() ? value.trim() : fallback)
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** 规范化插件配置。 */
export function resolveConfig(config = {}) {
  const presets = {}
  const raw = config.presets && typeof config.presets === 'object' ? config.presets : {}
  for (const [presetId, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue
    presets[presetId] = {
      plugins: value.plugins && typeof value.plugins === 'object' ? value.plugins : {},
      add: Array.isArray(value.add) ? value.add : [],
    }
  }
  return {
    profileDir: text(config.profileDir),
    profile: text(config.profile, 'desktop'),
    appRoot: text(config.appRoot),
    autoSync: config.autoSync !== false,
    context: {
      contextWindow: finite(config.context?.contextWindow) ?? CONTEXT_DEFAULTS.contextWindow,
      maxOutputTokens: finite(config.context?.maxOutputTokens) ?? CONTEXT_DEFAULTS.maxOutputTokens,
      headroomTokens: finite(config.context?.headroomTokens) ?? CONTEXT_DEFAULTS.headroomTokens,
    },
    presetTweaks: presets,
  }
}

function resourcesPathOf() {  const path = process.resourcesPath
  if (!path || typeof path !== 'string') return undefined
  if (existsSync(join(path, 'app.asar')) || existsSync(join(path, 'app'))) return path
  return undefined
}

export function resolveProfile(settings) {
  return resolveProfileDir({
    config: { profileDir: settings.profileDir, profile: settings.profile },
    moduleUrl: import.meta.url,
    argv: process.argv,
  })
}

export function resolvePaths(settings) {
  const profile = resolveProfile(settings)
  const sources = resolveAppSources({
    config: { appRoot: settings.appRoot },
    resourcesPath: resourcesPathOf(),
    execPath: process.execPath,
  })
  if (sources.length === 0) {
    throw new Error(
      '找不到 DSH app 的 resources 目录（app.asar / app）。' +
        '请用 --resources "<DSH 安装目录>/resources" 或插件配置里的 appRoot 指定',
    )
  }
  return { profile, sources, patchPath: join(profile.dir, PATCH_FILE) }
}

/** 把 contextWindow 与阈值换算成“多少 token 触发 / 保留多少”。 */
export function triggersFor(settings, presetId = 'cordis') {
  const knob = settings.presetTweaks[presetId]?.plugins?.['compaction-basic']?.config ?? KNOB_DEFAULTS
  const { contextWindow, maxOutputTokens, headroomTokens } = settings.context
  const ratio = finite(knob.thresholdRatio) ?? KNOB_DEFAULTS.thresholdRatio
  const retain = finite(knob.retainRatio) ?? KNOB_DEFAULTS.retainRatio
  const byRatio = Math.floor(contextWindow * ratio)
  const byBudget = contextWindow - maxOutputTokens - headroomTokens
  return {
    thresholdRatio: ratio,
    retainRatio: retain,
    contextWindow,
    thresholdTokens: Math.min(byRatio, byBudget),
    retainTokens: Math.floor(contextWindow * retain),
    byBudget,
  }
}

export function createKit(config = {}) {
  const settings = resolveConfig(config)
  let cachedPaths
  let cachedProfile

  const profileOf = () => (cachedProfile ??= resolveProfile(settings))
  const pathsOf = () => (cachedPaths ??= resolvePaths(settings))
  const readPatch = (paths) => (existsSync(paths.patchPath) ? readFileSync(paths.patchPath, 'utf8') : '')

  /** 用户预设所在的 DSH 数据目录（$DSH_HOME，缺省 ~/.dsh）。 */
  const homeDir = () => text(process.env.DSH_HOME) || join(homedir(), '.dsh')
  const readUserPresets = () => discoverUserPresets(homeDir())

  /**
   * 把 tweaks 分成两类：
   *  - 上游 shipped preset（app.asar 里的 preset-<id> 行）→ 走 profile 托管块；
   *  - 用户预设（$DSH_HOME/.agent-presets/<id>/agent.cordis.yml）→ 就地在文件里补 config。
   * dsh-purge 之类插件注册的预设属于后者，托管块对它完全无效，这就是“阈值改了没反应”的根因。
   */
  const planUserTargets = (active) => {
    const presets = readUserPresets()
    const out = []
    for (const [presetId, value] of Object.entries(active.presetTweaks)) {
      const found = presets.get(presetId)
      if (!found) continue
      const knobs = value?.plugins?.['compaction-basic']?.config ?? {}
      out.push({ presetId, found, knobs, plan: planUserPreset({ presetId, text: found.text, knobs }) })
    }
    return { presets, out }
  }

  const planUpstream = (active, patchText, paths, userIds) =>
    planSync({ sources: paths.sources, presetTweaks: active.presetTweaks, patchText, knownIds: userIds })

  /** settings.json 优先于插件 config：面板保存后不必重启就能被工具/CLI 看到。 */
  const currentSettings = () => {
    // 只读 settings.json，不解析 app.asar：CLI 的 report / set 在 app 之外也要能跑
    const profile = profileOf()
    const stored = readSettings(profile.dir)
    const merged = { ...settings, presetTweaks: { ...settings.presetTweaks } }
    for (const [presetId, value] of Object.entries(stored.presets ?? {})) {
      merged.presetTweaks[presetId] = {
        plugins: value.plugins && typeof value.plugins === 'object' ? value.plugins : {},
        add: Array.isArray(value.add) ? value.add : [],
      }
    }
    return merged
  }

  return {
    settings,

    get paths() {
      return pathsOf()
    },

    currentSettings,

    readPatch() {
      return readPatch(pathsOf())
    },

    /** 供面板/CLI 展示：这台机器上有哪些用户预设（dsh-purge 的 unrestricted 就在里面）。 */
    listUserPresets() {
      return [...readUserPresets().values()].map((item) => ({
        presetId: item.presetId,
        file: item.file,
        sha: item.sha,
      }))
    },

    describe() {
      const paths = pathsOf()
      const active = currentSettings()
      const patchText = readPatch(paths)
      const { presets: userMap, out: userTargets } = planUserTargets(active)
      const { entries, problems, upstream } = planUpstream(active, patchText, paths, [...userMap.keys()])
      const managed = parseManagedBlocks(patchText)
      const presetIds = Object.keys(active.presetTweaks)
      const foreign = presetIds.flatMap((presetId) =>
        findForeignRows(patchText, presetId).map((line) => ({ presetId, line: line + 1 })),
      )
      const userProblems = userTargets
        .filter((item) => item.plan.conflicts.length > 0)
        .map((item) => `${item.presetId}（用户预设）里已有不同阈值：${item.plan.conflicts.map((c) => `${c.key}=${c.current}≠${c.wanted}`).join(', ')}`)
      const userEntries = userTargets.map((item) => ({
        presetId: item.presetId,
        kind: 'user',
        file: item.found.file,
        sha: item.found.sha,
        applied: !item.plan.changed && item.plan.applied,
        inserted: item.plan.inserted,
        conflicts: item.plan.conflicts,
        reason: item.plan.reason,
      }))
      const focus = userTargets[0]?.presetId ?? presetIds[0] ?? 'cordis'
      const fallbackKnob = userTargets[0]?.knobs
      return {
        profileDir: paths.profile.dir,
        profileVia: paths.profile.via,
        patchPath: paths.patchPath,
        sources: paths.sources.map((item) => `${item.kind}:${item.path}`),
        upstreamPresets: [...upstream.keys()].sort(),
        userPresets: [...userMap.keys()].sort(),
        userPresetDir: join(homeDir(), AGENT_PRESET_DIR),
        managed: managed.map((block) => ({ presetId: block.presetId, sha: block.sha, upstreamPath: block.upstreamPath })),
        entries,
        userEntries,
        targets: [
          ...entries.map((entry) => ({
            presetId: entry.presetId,
            kind: 'upstream',
            applied: Boolean(entry.previousSha) && !entry.drifted,
            source: entry.upstreamPath,
          })),
          ...userEntries.map((entry) => ({
            presetId: entry.presetId,
            kind: 'user',
            applied: entry.applied,
            source: entry.file,
            conflicts: entry.conflicts,
            reason: entry.reason,
          })),
        ],
        foreign,
        problems: [...problems, ...userProblems],
        presets: presetIds,
        triggers: triggersFor(active, focus),
        knobs: active.presetTweaks[focus]?.plugins?.['compaction-basic']?.config ?? fallbackKnob ?? KNOB_DEFAULTS,
        restartRequired: false,
      }
    },

    preview() {
      const paths = pathsOf()
      const active = currentSettings()
      const { presets: userMap, out: userTargets } = planUserTargets(active)
      const { blocks, problems } = planUpstream(active, readPatch(paths), paths, [...userMap.keys()])
      if (problems.length > 0) throw new Error(problems.join('; '))
      const chunks = blocks.map((block) => block.join('\n'))
      for (const item of userTargets) {
        if (!item.plan.changed) continue
        chunks.push(
          [
            `# ${item.found.file}（用户预设 ${item.presetId}，就地插入）`,
            ...item.plan.inserted.map((key) => `+ ${key}: ${JSON.stringify(item.knobs[key] ?? item.knobs.auto)}`),
            item.plan.conflicts.length > 0
              ? `! 冲突不覆盖：${item.plan.conflicts.map((c) => `${c.key}=${c.current}`).join(', ')}`
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
        )
      }
      return chunks.join('\n\n')
    },

    sync({ force = false, mode = 'append' } = {}) {
      const paths = pathsOf()
      const active = currentSettings()
      const patchText = readPatch(paths)
      const presetIds = Object.keys(active.presetTweaks)
      if (presetIds.length === 0) throw new Error('还没有配置任何预设：先在面板里保存一次阈值，或运行 CLI set')
      const { presets: userMap, out: userTargets } = planUserTargets(active)
      const { blocks, entries, problems } = planUpstream(active, patchText, paths, [...userMap.keys()])
      const conflicts = userTargets.filter((item) => item.plan.conflicts.length > 0)
      if (conflicts.length > 0) {
        problems.push(
          ...conflicts.map(
            (item) =>
              `${item.presetId}（用户预设）：文件里已有不同阈值 ${item.plan.conflicts.map((c) => `${c.key}=${c.current}`).join(', ')}，` +
              '为免吞掉手写值没有覆盖；先手工改成一致，或删除那几个键后重跑 sync',
          ),
        )
      }
      if (problems.length > 0) throw new Error(problems.join('; '))

      const written = []
      const backups = []
      let changed = false
      const upstreamIds = entries.map((entry) => entry.presetId)
      if (blocks.length > 0) {
        const result = commitSync({
          profileDir: paths.profile.dir,
          blocks,
          presetIds: upstreamIds,
          patchText,
          force,
          mode,
        })
        if (result.changed) {
          changed = true
          if (result.backup) backups.push(result.backup)
        }
      }
      for (const item of userTargets) {
        if (!item.plan.changed) continue
        const result = writeUserPreset({
          file: item.found.file,
          text: item.plan.text,
          profileDir: paths.profile.dir,
          presetId: item.presetId,
        })
        changed = true
        written.push({ presetId: item.presetId, file: result.path, inserted: item.plan.inserted })
        if (result.backup) backups.push(result.backup)
      }
      return {
        changed,
        path: paths.patchPath,
        backup: backups[0] ?? null,
        backups,
        written,
        entries,
        userEntries: userTargets.map((item) => ({
          presetId: item.presetId,
          file: item.found.file,
          applied: true,
          inserted: item.plan.inserted,
        })),
        restartRequired: changed,
      }
    },

    clear() {
      const paths = pathsOf()
      const patchText = readPatch(paths)
      const managed = parseManagedBlocks(patchText)
      if (managed.length === 0) return { changed: false, removed: 0, restartRequired: false }
      const result = writePatchFile(paths.profile.dir, spliceBlocks(patchText, []))
      return { ...result, removed: managed.length, restartRequired: result.changed }
    },

    /**
     * 效果台账：读本机会话日志统计真实用量，并回放“当前阈值 vs 默认阈值”的节省估算。
     * 只读本地文件；缓存放在 profile 目录下，第二次调用不再重解压。
     */
    async report({ days = 7 } = {}) {
      const profile = profileOf()
      const active = currentSettings()
      const focus = Object.keys(active.presetTweaks)[0] ?? 'cordis'
      const knob = active.presetTweaks[focus]?.plugins?.['compaction-basic']?.config ?? {}
      const home = text(process.env.DSH_HOME) || join(homedir(), '.dsh')
      return loadReportAsync({
        home,
        cachePath: join(profile.dir, 'dsh-context-kit', 'usage-cache.json'),
        days: Math.min(90, Math.max(1, Number(days) || 7)),
        contextWindow: active.context.contextWindow,
        thresholdRatio: finite(knob.thresholdRatio) ?? KNOB_DEFAULTS.thresholdRatio,
        retainRatio: finite(knob.retainRatio) ?? KNOB_DEFAULTS.retainRatio,
      })
    },

    /** 面板/CLI 保存：只写 settings.json（不写 YAML），返回最新状态。 */
    saveCompaction(input = {}) {
      const profile = profileOf()
      const stored = readSettings(profile.dir)
      const presetId = text(
        input.presetId,
        Object.keys(stored.presets ?? {})[0] ?? Object.keys(settings.presetTweaks)[0] ?? 'cordis',
      )
      const knobs = {
        auto: input.auto !== false,
        thresholdRatio: Number(input.thresholdRatio ?? KNOB_DEFAULTS.thresholdRatio),
        retainRatio: Number(input.retainRatio ?? KNOB_DEFAULTS.retainRatio),
      }
      if (!(knobs.thresholdRatio > 0 && knobs.thresholdRatio <= 1)) {
        throw new Error('thresholdRatio 必须在 (0,1] 之间')
      }
      if (!(knobs.retainRatio > 0 && knobs.retainRatio < knobs.thresholdRatio)) {
        throw new Error('retainRatio 必须 > 0 且小于 thresholdRatio')
      }
      const next = setCompaction(stored, presetId, knobs, text(input.group, 'compaction'))
      writeSettings(profile.dir, next)
      const merged = { ...settings, presetTweaks: { ...settings.presetTweaks, ...next.presets } }
      return {
        saved: true,
        presetId,
        knobs,
        settingsPath: join(profile.dir, 'dsh-context-kit', 'settings.json'),
        triggers: triggersFor(merged, presetId),
      }
    },
  }
}
