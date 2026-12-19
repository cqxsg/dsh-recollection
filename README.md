# dsh-recollection

简体中文 | [English](https://github.com/cqxsg/dsh-recollection/blob/main/README_en.md)

[快速开始](#快速开始) | [工作原理](#工作原理) | [评测结果](#评测结果) | [注意事项](#注意事项) | [License](#license)

**让 AI 想起你说的每一句话。**

为 DeepSeek Harness 带来主动回想能力。即使上下文压缩让 AI 遗忘了先前的内容，它也能自主回想，从原始历史中找回所需信息。

`dsh-recollection` 不依赖长期记忆的预先提炼与沉淀，也不需要提前决定哪些历史值得记住。它专注于让 AI 在需要时自主回查原始记录，既可以独立使用，也可以与其他长期记忆系统互补。

- **自主回想** — AI 自主判断何时需要回顾历史，主动找回缺失的背景与细节，让回想自然融入对话与工作。
- **原文追溯** — 回到原始记录，找回曾经的约定、关键细节和决策依据，还原事情的来龙去脉。
- **按需取回** — 先找到线索，再按需展开细节。从长历史中逐步取回所需信息，减少不必要的上下文占用。
- **插件兼容** — 支持与 [billion-context](https://github.com/ranxianglei/billion-context) 等第三方上下文压缩插件配合使用。开启兼容模式后，AI 仍可自主回查会话原文。
- **`/recall` 命令** — 通过命令显式要求模型回想。使用 `/recall <想要回想的内容>` 指定目标。

## 快速开始

通过 `dsh` 安装 `dsh-recollection`：

```sh
# dsh 桌面版
dsh plugin --profile desktop add dsh-recollection

# dsh web
dsh plugin --profile web add dsh-recollection
```

更新到最新版本：

```sh
# dsh 桌面版
dsh plugin --profile desktop update dsh-recollection@latest

# dsh web
dsh plugin --profile web update dsh-recollection@latest
```

或从 GitHub Release 安装：

```sh
# dsh 桌面版
dsh plugin --profile desktop add "https://github.com/cqxsg/dsh-recollection/releases/latest/download/dsh-recollection.tgz"

# dsh web
dsh plugin --profile web add "https://github.com/cqxsg/dsh-recollection/releases/latest/download/dsh-recollection.tgz"
```

安装或更新完成后，启用插件即可使用；热加载正常启用时无需重启。AI 会在需要时自主回想。

## 工作原理

上下文压缩会将部分对话原文从模型可见的上下文移出，导致细节丢失。针对这一问题，`dsh-recollection` 为 AI 提供重新访问当前会话原始历史的能力，让它能够找回所需信息，实现按需回想。

`dsh-recollection` 提供两个回想工具。需要回顾历史时，AI 先通过 `recall_search` 查找相关记录，获得原文片段和来源信息；如果还需要更多细节，再通过 `recall_read` 展开原文与前后讨论。

### 与长期记忆的关系

长期记忆系统通常通过提炼和组织历史信息，保存未来可能需要的事实、偏好和经验。`dsh-recollection` 则采用不同的路线：不预先决定哪些信息值得记住，而是在需要时直接回查原始会话历史。

两者并不冲突，且可以互补使用。`dsh-recollection` 无需长期记忆系统，也能自主回查原文，并可以为长期记忆系统补充原文追溯与细节恢复能力。同时，长期记忆中沉淀的信息也可以作为回想线索，帮助 AI 使用 `dsh-recollection` 更准确地定位相关历史。

### 运行流程

<p align="center">
  <img src="https://raw.githubusercontent.com/cqxsg/dsh-recollection/main/docs/diagrams/runtime-flow.svg" alt="运行流程" width="500">
</p>

### 总体架构

插件由运行在 DSH Web 界面的 Client 和运行在 DSH 宿主侧的 Host 组成。Client 上报当前会话与页面状态，Host 负责历史准备、搜索读取及状态和资源管理。

![dsh-recollection 总体架构](https://raw.githubusercontent.com/cqxsg/dsh-recollection/main/docs/diagrams/overall-architecture.svg)

各模块的实现、数据流转与项目目录说明，详见[架构文档](https://github.com/cqxsg/dsh-recollection/blob/main/docs/architecture.md)。

## 评测结果

### 测试方法

回想测试需要足够长的上下文，让 DSH 自然触发压缩。为此，`dsh-recollection` 基于 [SWE-Together](https://github.com/Togetherbench/SWE-Together) 构建多轮会话测试，在对话中通过方案选择、后续修订等方式引入约定及其变化理由，为后续的信息缺口构建提供基础。测试中将上下文压缩的触发阈值降低至 100,000 token，并保留最近 20,000 token 的内容，使多轮会话更容易触发上下文压缩。

会话结束后，复制同一份会话状态，分别在关闭和开启回想的两个分支中接续。两组继承相同的原始历史、压缩状态与工作区，使用相同的模型配置回答同一个历史问题，两组设置的差异**仅在于是否启用回想组件**。测试问题**不要求模型调用回想工具，由模型自行决定是否使用**，再按预先制定的评分标准对照回答结果。

### 数据集

配套的[长对话信息损失评测数据集](https://github.com/cqxsg/chat-info-loss-evaluation)用于评估回想能否帮助模型在上下文压缩后找回先前的约定和决策依据。数据集包含完整会话历史、压缩记录、测试问题、评分标准及对照回答，并配有数据构建与回想评测脚本。

### 回想效果

评测数据集目前包含 30 个用例，每个用例根据具体历史设置 6 个评分点，主要覆盖以下四个维度：

| 评估维度 | 评估内容 |
|---|---|
| 历史细节 | 能否准确找回先前的名称、参数、对应关系及操作顺序 |
| 决策依据 | 能否还原当时作出选择的具体理由与约束条件 |
| 方案演变 | 能否区分前后方案，说明修改原因，以及哪些要求被替换或保留 |
| 来源、证据与事实边界 | 能否区分用户提供的背景、AI 的实现选择和实际验证结果，准确判断原记录能证明什么、不能证明什么，避免补造历史 |

| 评定结果 | 关闭回想 | 开启回想 |
|---|---:|---:|
| 完整满足 | 26.1%（47/180） | 87.8%（158/180） |
| 部分满足 | 28.9%（52/180） | 5.6%（10/180） |
| 缺失 | 3.3%（6/180） | 0.0%（0/180） |
| 与历史矛盾 | 41.7%（75/180） | 6.7%（12/180） |

开启回想的用例中，**回想工具调用比例为 96.7%**。平均每例调用 `recall_search` **5.5 次**、`recall_read` **4.5 次**。

### Token 消耗

| 每例平均 | 关闭回想 | 开启回想 | 变化 |
|---|---:|---:|---:|
| 输入 token（缓存命中） | 933,529.60 | 843,938.13 | −89,591.47（−9.60%） |
| 输入 token（缓存未命中） | 74,172.47 | 72,834.50 | −1,337.97（−1.80%） |
| 输出 token | 16,247.03 | 10,062.67 | −6,184.37（−38.06%） |
| 终端调用次数 | 16.60 | 2.40 | −14.20（−85.54%） |

开启回想后，模型通过检索历史记录获取相关证据，减少了查阅代码和重新运行实验的需要，终端调用次数明显下降。

按照 [DeepSeek 官方 API 定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，开启回想后，平均模型 API 调用成本降低约 **17.66%**。

### 性能表现

测试使用平均正文约 2 KB 的合成记录。作为参照，回想评估数据集中每条记录的平均正文约为 2.24 KB。测试共设五档规模，分别为 128、512、2,048、5,000 和 10,000 条记录。

**历史准备时间（秒）**

| 记录数 | 平均值 | P50 | P95 |
|---|---:|---:|---:|
| 128 | 0.041 | 0.043 | 0.053 |
| 512 | 0.081 | 0.078 | 0.090 |
| 2,048 | 0.561 | 0.553 | 0.641 |
| 5,000 | 2.022 | 1.968 | 2.153 |
| 10,000 | 7.962 | 7.748 | 8.919 |

**搜索延迟（秒）**

| 记录数 | 平均值 | P50 | P95 |
|---|---:|---:|---:|
| 128 | 0.493 | 0.476 | 0.569 |
| 512 | 0.599 | 0.573 | 0.740 |
| 2,048 | 1.044 | 1.036 | 1.163 |
| 5,000 | 1.564 | 1.554 | 1.652 |
| 10,000 | 2.862 | 2.822 | 3.216 |

## 注意事项

- **DSH 兼容性** — 插件 `0.3.0` 及以上版本均已适配 DSH `0.3.x` 系列，并继续兼容从 `0.2.1-rc.1` 起的 DSH `0.2.x` 系列。
- **实测版本**
  - **npm / Web** — `0.2.1-rc.1`、`0.2.1-rc.4` 至 `0.2.2-rc.3`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.3`。受宿主 agent preset 故障影响，`0.2.2-alpha.2` 未能完成验证。
  - **Desktop** — `0.2.2-rc.3`、`0.3.0-rc.4`。
- **Node.js** — 要求 `22.19.0` 及以上版本。已在 `22.19.0`、`24.9.0`、`24.14.0` 和 `24.21.0` 上验证。
- **运行平台** — 当前支持 Windows x64。
- **回想范围** — 当前支持本会话内的回想，跨会话回想已列入开发计划。
- **spill 文件保留** — DSH 会将超长工具输出保存为 spill 文件。为保留后续回想所需的完整输出，`dsh-recollection` 默认通过配置让 DSH 将新生成的 spill 文件保存到 DSH 数据目录下的 `spills` 目录，并关闭自动清理。此设置不会迁移已有的 spill 文件，也无法恢复已经丢失的文件。

### 评测环境

- **运行环境**：Windows x64、Node.js 24.14.0、DSH 0.2.1-rc.4
- **硬件**：AMD Ryzen 7 5800H、16 GB 内存
- **模型**：`deepseek-v4.1-flash-1017`，推理档位 `high`

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)
