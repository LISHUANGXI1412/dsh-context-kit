# dsh-context-kit

> 如果这个插件帮到了你，欢迎给仓库点个 Star ⭐：https://github.com/LISHUANGXI1412/dsh-context-kit

在不冻结 agent preset 的前提下，调整 DSH 的自动压缩阈值。

| 部分 | 作用 |
| --- | --- |
| **preset tuner**（宿主） | 把自动压缩的触发点前移；并且不冻结 preset——它从应用内自带的 preset 原文重新生成覆盖，而不是手写一份副本。 |
| **设置面板**（Web） | **设置 → 上下文** 页面：拖动触发点、应用、预览、移除。不用编辑 YAML。 |
| **包入口**（宿主，`host.js`） | 一个刻意为空的插件行，只为让 `dsh-context-kit` 本身留在组合树里。DSH 按**包名**挂载浏览器半边；只有 `dsh-context-kit/tuner` 这样的子路径行时，设置页会静默加载失败。 |

> 上下文索引在 0.3.0 已迁到 **[dsh-token-trim](https://www.npmjs.com/package/dsh-token-trim)**：
> 工具结果治理、上下文索引和「节省」视图都由它负责。想要回那个指针索引，就把它装在旁边。

为什么要调阈值：压缩是真正影响账单的杠杆。在 410K 压缩而不是 679K，可以避免每一步都把触发点以上的区域重新发一遍。

## 安装

```bash
dsh plugin add dsh-context-kit
```

重启 DSH 之后你会得到：

- tuner 宿主插件（`context-kit-tuner`）和一个空的包入口行（`context-kit`），
- **设置 → 上下文** 页面，
- `preset_tuner` 工具，
- 一个 `dsh-context-kit` CLI。

## 面板：设置 → 上下文

- **Compact at** —— 触发压缩的上下文占比（默认 `0.5` → 约 524K）。
- **Keep after compact** —— 压缩后保留多少（默认 `0.16` → 约 168K）。
- **保存** 只写 `settings.json`；**应用到 profile** 才重新生成 profile 覆盖，并提示你重启。**预览** 会在写入前展示将要生成的 YAML 原文。
- **移除覆盖** 删除托管块，回落到上游默认值。

保存不等于应用：你没点「应用」之前面板绝不碰 YAML，应用也绝不会静默发生。

存储位置：

```
<profile>/dsh-context-kit/settings.json          # 面板编辑的值
<profile>/dsh-context-kit/usage-cache.json       # 解析后的会话统计，按 path+mtime+size 缓存
<profile>/cordis.patch.yml                       # 托管块：生成出来的，不是手写
<profile>/dsh-context-kit/backups/               # 每次覆盖都保留上一份（最近 10 份）
```

优先级：`settings.json` 高于插件在 bundle/patch 里的 `config.presets`。实践中插件行可以一直空着（`presets: {}`），数字只活在面板里——`cordis.patch.yml` 的托管块永远反映你最后一次应用的结果。

## 效果度量

面板第三张卡回答「到底省了吗」，并且不假装知道它其实不知道的事。

**实测**（读 `~/.dsh/sessions/**/session.v4.jsonl.zstd`）：步数、缓存命中/未命中/输出 token、压缩次数、平均与峰值上下文、以命中当量的成本（`miss × 10`、`output × 15`，hit = 1），以及一个返工信号——重复的相同工具调用，那是压缩压太狠的第一个征兆。

**按策略归因。** 在 ~712K 压缩的会话和在 ~419K 压缩的会话跑在不同阈值下，所以账本按观测到的触发高度分桶（8K 一桶；从未压缩过的会话标为不可归类）。「当前阈值下的数据」告诉你这份窗口里有多少真的来自你现在看的这个设置——刚改完旋钮时它是 0，然后慢慢长起来。当前策略没有数据时，别从那个窗口里读数。

**估算**（UI 和 CLI 都明确标注）：相对出厂默认值（`0.8 / 0.16`）的节省。它把你真实的每步增长在两种策略下各回放一遍。这是模型，不是账单：它假设同样的工作、同样的价格比，也不给丢失的细节定价。

隐私：纯本地。插件只读会话日志、在 `settings.json` 旁边写缓存，不向任何地方发送数据。首次运行要解压最近的会话（几秒），之后走缓存。

## 为什么要绕这么一圈（冻结问题）

活的 `compaction-basic` 实例在 **agent preset 内部**，位于一个 `isolate` 的组里。宿主级插件够不到那个服务；而 profile 里写一行 `- id: compaction-basic` 会命中一个不活跃的遗留行——看起来对，实际什么都没做。

覆盖 preset 行会整体替换它的 `config`，所以唯一的入口是把整个 preset 重新陈述一遍。手写这份副本就等于冻结 preset：从此收不到上游更新。tuner 的做法是从**正在运行的应用**里读 preset（`resources/app.asar`）再重新生成：

- 上游原文逐字节保留，
- 你的改动只以加行的方式插入，
- 结果放在带标记的托管块里，
- DSH 升级后，下次启动（或点「应用」）会按新的上游 preset 重新生成。

单元测试对着真实随包 preset 断言「只插入不改写」，另有一个实时检查端到端读本机 `app.asar`。

## CLI

```bash
dsh-context-kit status
dsh-context-kit set --threshold 0.5 --retain 0.16 --preset cordis
dsh-context-kit sync [--force --mode replace]
dsh-context-kit preview
dsh-context-kit clear
dsh-context-kit report [--days 7]
```

自动找不到应用时加 `--resources "<DSH 安装目录>/resources"`。
要接管一份手写覆盖，必须 `--force --mode replace`；不加它会拒绝并指出具体行号。

## 工具

```text
preset_tuner(action="status" | "preview" | "sync" | "clear" | "report", days?)
```

`status` 只读，报告上游是否漂移；`sync` 写盘并提示重启；`report` 返回与面板卡片相同的实测/估算摘要。

## 安全

- **失败即不动。** 上游 preset 找不到、解不开或无法安全修改（插件改名、布局变化、键已被上游设置）时，一个字节都不写。
- **绝不改写上游文本**，只插入。
- **绝不静默掩盖上游值**：要配置的键上游已经设了，就中止。
- **不吞手写覆盖**，除非你显式强制。
- **备份 + 幂等**：输入没变就不写，不制造无谓的重启噪音。

## 回滚

```bash
dsh-context-kit clear     # 然后重启
```

备份仍在 `<profile>/dsh-context-kit/backups/`。

## 许可

MIT
