// 用户平面预设（$DSH_HOME/.agent-presets/<id>/agent.cordis.yml）阈值注入测试。
// 场景来自真实回归：dsh-purge 注册的 `unrestricted` 预设里 compaction-basic 没有 config，
// profile 的托管块覆盖不到它，于是“阈值改了没反应”。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  discoverUserPresets,
  findCompactionRow,
  planUserPreset,
  writeUserPreset,
} from '../lib/tuner/user-presets.mjs'

const USER_PRESET = `- id: persona
  name: '@deepseek-ai/dsh-persona'

- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'

    - id: command-compact
      name: '@deepseek-ai/dsh-command-compact'
`

const KNOBS = { auto: true, thresholdRatio: 0.35, retainRatio: 0.1 }

const fakeHome = () => mkdtempSync(join(tmpdir(), 'context-kit-home-'))

function installUserPreset(home, id, text = USER_PRESET) {
  const dir = join(home, '.agent-presets', id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'agent.cordis.yml')
  writeFileSync(file, text, 'utf8')
  return file
}

test('发现用户预设：只认 .agent-presets/<id>/agent.cordis.yml', () => {
  const home = fakeHome()
  installUserPreset(home, 'unrestricted')
  mkdirSync(join(home, '.agent-presets', 'broken'), { recursive: true })
  const found = discoverUserPresets(home)
  assert.deepEqual([...found.keys()], ['unrestricted'])
  assert.equal(found.get('unrestricted').presetId, 'unrestricted')
  assert.ok(found.get('unrestricted').sha)
})

test('定位 compaction-basic 行块（组内缩进 4）', () => {
  const lines = USER_PRESET.split('\n')
  const row = findCompactionRow(lines)
  assert.ok(row)
  assert.equal(lines[row.start].trim(), '- id: compaction-basic')
  assert.equal(row.rowIndent, 4)
  assert.equal(lines[row.end].trim(), '- id: command-compact')
})

test('没有 config 时补出 config 段，且只插入不改写', () => {
  const plan = planUserPreset({ presetId: 'unrestricted', text: USER_PRESET, knobs: KNOBS })
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.inserted, ['auto', 'thresholdRatio', 'retainRatio'])
  assert.deepEqual(plan.conflicts, [])
  assert.match(plan.text, /\n {6}config:\n {8}auto: true\n {8}thresholdRatio: 0\.35\n {8}retainRatio: 0\.1\n/)
  // 原文每一行都必须按顺序仍然存在（纯插入）
  let cursor = 0
  const before = USER_PRESET.split('\n')
  for (const line of plan.text.split('\n')) {
    if (cursor < before.length && line === before[cursor]) cursor += 1
  }
  assert.equal(cursor, before.length, '输出不是“原文 + 插入行”')
  // 插入位置必须在 compaction-basic 与 command-compact 之间
  const idx = plan.text.search(/\n {6}config:\n {8}auto: true/)
  assert.ok(idx > 0)
  assert.ok(plan.text.indexOf('- id: compaction-basic') < idx)
  assert.ok(idx < plan.text.indexOf('- id: command-compact'))
})

test('重复写入幂等：值一致时 changed=false', () => {
  const first = planUserPreset({ presetId: 'unrestricted', text: USER_PRESET, knobs: KNOBS })
  const second = planUserPreset({ presetId: 'unrestricted', text: first.text, knobs: KNOBS })
  assert.equal(second.changed, false)
  assert.equal(second.applied, true)
  assert.deepEqual(second.conflicts, [])
})

test('已有部分键时只补缺失键', () => {
  const text = USER_PRESET.replace(
    "    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n",
    "    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n      config:\n        auto: true\n",
  )
  const plan = planUserPreset({ presetId: 'unrestricted', text, knobs: KNOBS })
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.inserted, ['thresholdRatio', 'retainRatio'])
  assert.equal(plan.text.match(/auto: true/g).length, 1)
})

test('手写值与 settings 不一致时报冲突、不覆盖', () => {
  const text = USER_PRESET.replace(
    "    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n",
    "    - id: compaction-basic\n      name: '@deepseek-ai/dsh-compaction-basic'\n      config:\n        auto: true\n        thresholdRatio: 0.5\n        retainRatio: 0.12\n",
  )
  const plan = planUserPreset({ presetId: 'unrestricted', text, knobs: KNOBS })
  assert.equal(plan.changed, false)
  assert.equal(plan.applied, false)
  assert.deepEqual(
    plan.conflicts.map((item) => [item.key, item.current, item.wanted]),
    [
      ['thresholdRatio', '0.5', '0.35'],
      ['retainRatio', '0.12', '0.1'],
    ],
  )
  assert.match(plan.reason, /不一致/)
})

test('找不到 compaction-basic 行时明确报告，不瞎写', () => {
  const plan = planUserPreset({ presetId: 'weird', text: '- id: persona\n  name: x\n', knobs: KNOBS })
  assert.equal(plan.changed, false)
  assert.equal(plan.applied, false)
  assert.match(plan.reason, /找不到 compaction-basic/)
})

test('落盘：写文件 + 留备份', () => {
  const home = fakeHome()
  const profile = mkdtempSync(join(tmpdir(), 'context-kit-profile-'))
  const file = installUserPreset(home, 'unrestricted')
  const plan = planUserPreset({ presetId: 'unrestricted', text: readFileSync(file, 'utf8'), knobs: KNOBS })
  const result = writeUserPreset({ file, text: plan.text, profileDir: profile, presetId: 'unrestricted' })
  assert.equal(result.path, file)
  assert.ok(result.backup && existsSync(result.backup))
  assert.equal(readFileSync(result.backup, 'utf8'), USER_PRESET)
  assert.match(readFileSync(file, 'utf8'), /thresholdRatio: 0\.35/)
  assert.ok(!existsSync(`${file}.dsh-context-kit.tmp`), '临时文件要清掉')
})
