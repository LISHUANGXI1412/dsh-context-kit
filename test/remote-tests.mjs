// 回归：DSH 0.3.0-rc.1（cordis 4.2.0）上 Remote 服务必须能注册出 typertRemote。
// 旧依赖 @deepseek-ai/dsh-typert-protocol@0.2.1-rc.2 的 bindTypertRemote 会读 ctx.root，
// cordis 4.2.0 已移除 ctx.root，服务构造抛错且被 Cordis 吞掉 → Settings → Context RPC 全部失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { ContextKitRemoteService } from '../lib/remote.mjs'

const fakeKit = {
  describe: () => ({ ok: true, profileDir: 'fake' }),
  preview: () => '',
  saveCompaction: () => ({ saved: true }),
  sync: () => ({ changed: false }),
  clear: () => ({ changed: false }),
  report: async () => ({}),
  paths: { patchPath: 'fake/cordis.patch.yml' },
}

test('ContextKitRemoteService 在 cordis 4.2 上能绑定 typert remote 并暴露方法', () => {
  const ctx = new Context()
  const service = new ContextKitRemoteService(ctx, { kit: fakeKit })
  assert.ok(service.typertRemote, '应存在 typertRemote 元数据')
  assert.equal(service.typertRemote.serviceKey, 'contextKit')
  assert.equal(service.typertRemote.namespace, 'contextKit')
  const methods = remoteMethods(service).map((marker) => marker.exportName ?? marker.method)
  for (const name of ['status', 'preview', 'save', 'sync', 'clear', 'report', 'toolSavings']) {
    assert.ok(methods.includes(name), `应暴露 contextKit/${name}`)
  }
})

test('ContextKitRemoteService 方法可调用（status）', () => {
  const ctx = new Context()
  const service = new ContextKitRemoteService(ctx, { kit: fakeKit })
  assert.deepEqual(service.status(), { ok: true, profileDir: 'fake' })
})
