# dsh-side-chat — 侧边聊天（Side chat）

当前适配 DSH **0.2.1-rc.1 及之后的版本**（已在 **0.2.2-alpha.3** 与下限 **0.2.1-rc.1** 上验证），详见[兼容性变更](CHANGELOG.md)。

一个 [DSH](https://www.deepseek.com) 网页插件，**Codex 式侧边聊天的强化版本**：
在右侧面板提供按主会话隔离的独立聊天，具备 Codex 式的智能体能力——继承主会话的
工具集、模型、思考难度与权限预设，能感知所在工作目录；选中对话内容即可提问，AI 回复
也能**带回主会话**（直接带回或摘要后带回，写入草稿或注入为折叠提示行）。

在 Codex 式能力之上，它额外支持：当主会话的智能体弹出**问题弹框**向你提问时，可以
把问题与各个选项带入侧边聊天、让 AI 帮你分析，**不必打断当前流程**——想清楚后把答案
带回，再回答弹框即可。

> English docs: [README.md](./README.md).

## 功能

- **选中内容 → 侧边聊天提问。** 选中任意消息文本后，会浮出「在侧边聊天中提问」按钮，
  选中的内容会自动带入侧边聊天。
- **按主会话隔离。** 每个侧边聊天都是一个隐藏的普通 DSH 会话（通过
  `meta.parentSession` 关联发起它的主会话，并被归档，因此不会出现在主会话列表中）。
  DSH 0.1.7 不再允许已归档会话进入模型步，因此侧边聊天在回答期间会临时取消归档，
  该轮结束后立即恢复归档。宿主创建的会话不占任何工作区记录，所以即使在这段窗口里，
  它也只可能落在侧栏的「未分组」里，永远不会出现在发起它的工作区下。
  每个主会话各自拥有自己的侧边聊天。
- **继承主会话上下文。** 侧边聊天能感知它的发起会话与所在工作目录，并默认继承主会话的
  工具集、模型、思考难度与权限预设，可以像主会话一样作用于同一个工作区。
- **模型 / 思考难度 / 权限可调。** 复刻主会话的二级模型菜单（服务商 → 模型 → 思考难度）
  与权限菜单，每个侧边聊天可独立调整。
- **「需要时从工作区 / 主会话查信息」开关**（默认关闭）。开启后，侧边聊天在需要更多信息
  时，可读取工作区文件，并通过只读工具 `sidechat_parent_context` 按需查询父会话内容。
  开关由 Host 按实际投递的消息/Turn 实际控制读取权限，而不仅是提示词提示。
- **与正常对话一致的能力。** Markdown 回复、思考（推理）过程展示、图片附件（粘贴 /
  拖拽）、发送/停止按钮、思考时长显示 —— 均复用主会话同款 UI 组件。
- **AI 回复带回主会话。** 侧边聊天里的每条 AI 回复都能带回当前主会话：可鼠标选中
  部分内容后带回，或一键带回整段；两种方式都可选择 **「直接带回」**（原文）或
  **「摘要后带回」**（先用侧边聊天继承的模型生成摘要再带回）。带回的落地方式可在设置里
  选择：**写入输入框草稿**，或**注入为折叠提示行**（作为上下文，不写草稿、不发送）。
- **针对问题弹框答疑（不打断流程）。** 当主会话弹出「问题弹框」（智能体向用户提问）时，
  侧边面板会自动逐项列出问题和各个选项（无需手动选中文字）。每个问题可「带入全部」、每个
  选项可「带入」，且都支持 **继续已有侧边聊天** 或 **新建侧边聊天** 两种方式，让 AI 帮你
  分析后再回答——主会话静静等待，**流程不会被打断**。列表支持 **折叠 / 展开**，以及
  **删除单个 / 删除全部**（删除后不再出现）。
- **侧边聊天可删除。** 侧边聊天列表里的每个会话可单独删除，也可一次性「删除全部」。
- **自适应分辨率、可拖拽、可收起的面板。** 拖拽左边缘调整宽度（280–720 px）；面板宽度会
  自动钳制在窗口的约 40% 以内、并为主聊天区留出可用空间；窗口尺寸变化（换显示器、调整
  缩放）时会自动重新适配，上次的宽度也会被记住。可收起/展开；没有关闭按钮。
- **跟随语言设置。** 插件会跟随 DSH 的语言设置切换中文 / 英文界面。

## Codex 式侧边聊天（强化版）

本插件是 **Codex 式侧边聊天的强化版本**：在主会话旁边提供第二个智能体聊天；并在
Codex 式能力之上，额外支持针对当前**问题弹框**的侧边聊天——**全程不打断流程**。

**Codex 式基础能力。** 侧边聊天是一个真正的 DSH 智能体会话，而不是便签：

- **继承主会话的配置**：工具集、权限预设、模型 / 思考难度、工作目录，可以像主会话
  一样读写同一个工作区——受你为它选择的权限预设约束。
- **「需要时从工作区 / 主会话查信息」开关**（默认关闭）：任务需要更多上下文时，
  它可以读取工作区文件，并通过 `sidechat_parent_context` 按需查询父会话记录。
- **模型 / 思考难度 / 权限预设可按聊天调整**：难任务可以交给更强的模型，完全
  不影响主会话。
- **最终回复（或其摘要）可带回主会话**——写入输入框草稿，或注入为折叠提示行，像
  Codex 那样「把结果交接回去」，无需手动复制粘贴。

**强化点：问题弹框侧边聊天，不打断流程。** 主会话智能体向你提问时，常规流程会停在
原地等你回答。本插件让你继续推进：侧边面板自动列出问题与每个选项；把整个问题或任意
一个选项带入侧边聊天（新建或继续），让 AI 帮你分析，再把答案带回、回答弹框。主会话
只是静静等待——流程不被中断，你也不必在准备好之前被迫作答。

## 环境要求

- [Node.js](https://nodejs.org) ≥ 20
- [pnpm](https://pnpm.io)
- DSH `0.2.1-rc.1` 或更新版本。依赖声明是开区间 `>=0.2.1-rc.1`：DSH 以
  `includePrerelease` 校验 peer 范围，因此该预发布版本与之后的所有版本都在范围内
  （caret 或精确锁定会把新版本挡在门外，见 [AGENTS.md](./AGENTS.md)）。0.5.0 把下限
  移到 `0.2.1-rc.1`：该版本改变了本插件镜像的 `/api` 信任栅栏（监听绑定字面量、
  按协议归一化端口、`trustedHosts` 改由 `webStartup` 提供）。
- `pnpm build` 最后会跑 `check-seed-exports`：把客户端 bundle 对冻结模块表的
  引用与一份真实 DSH 安装做比对。若 `dsh` 不在 `PATH` 上而探测不到安装目录，
  可设 `DSH_INSTALL`（或传 `--shell`）；找不到目标时会跳过而不是失败。
- 之后还会跑 `check-dsh-compat`（也可单独执行 `pnpm check:dsh`）：要求每个
  `@deepseek-ai/dsh*` peer 都是单一开区间 `>=<floor>`、所有 peer 共用同一个 floor、
  且与 `dsh.plugin.json` 的 `engines.dsh` 一致，并校验 floor 不高于被测的 DSH 运行时。
- `pnpm verify:lines`（`scripts/verify-dsh-lines.mjs`）对**当前开发线**与**声明的 peer 下限线**
  各跑一遍完整套件：切换清单、把 `cordis`/`schemastery` 对齐到该线自己的 manifest，
  跑完自动复原。CI 每次 push 都会跑下限线。

**向前兼容就是这个开区间背后的设计规则。** peer 不设上界，所以任何更新的 DSH
（0.2.2-rc.1、0.2.3、0.3.0……）都不需要改清单就能装；host 端随后做**能力探测**
（有 `AgentModel` 走持久模型选择，没有就走 0.2.1 的耦合器），而不是比较版本号；
client 端由构建期的 `check-seed-exports` 与运行期的渲染兜底保护。向前兼容不是对未来
行为的空头承诺：安装期放行由开区间保证，运行期行为则用 `pnpm verify:lines` 对每条新线
重新实测。

## 构建

```bash
pnpm install
pnpm build
```

`pnpm build` 会先清空 `lib/`，再执行 `tsc -p tsconfig.build.json` 生成类型声明，
最后用 tsdown 打包出 host 端（`lib/index.js`）与 client 端
（`lib/client.js` + `lib/client-registry.js`）。

## CI 与发布

[GitHub Actions](.github/workflows) 覆盖两条流水线：

- **[`ci.yml`](.github/workflows/ci.yml)**：每次 push 到 `main` 及 pull request 时触发——
  安装依赖、类型检查、构建、运行测试脚本，并在 Node 20 / 22 下打包 tarball（作为 artifact 上传）。
- **[`publish.yml`](.github/workflows/publish.yml)**：推送 `v*` 标签时触发——构建并把包发布到
  **npm**，即 [`dsh-side-chat-plus`](https://www.npmjs.com/package/dsh-side-chat-plus)，
  用仓库的 `NPM_TOKEN` secret 鉴权。

包名为 `dsh-side-chat-plus`（npm 上的裸名 `dsh-side-chat` 属于另一维护者，因此发布以 `-plus` 命名）。

> **registry 依赖说明。** 本地和 CI 使用精确的 DSH `0.2.2-alpha.3` 开发依赖和同一份锁文件，无需本地 harness checkout 或 CI 专用 overrides。

## 部署

DSH web 从当前 profile 加载外部插件。本包是一个 **bundle**：它的
`package.json` 声明了 `dsh.bundle.patch` → [`cordis.patch.yml`](./cordis.patch.yml)，
其中的 `insert` 条目用于挂载插件。正是这个声明让 `dsh plugin add` 能一步完成
「安装 + 激活」。

> **信任边界。** `/sidechat/api/*` 与 DSH 自己的 `/api` 使用同一套栅栏：loopback、
> 监听器自身的绑定地址，或通过 `--trusted-host` 声明的 authority 三者之一放行；
> 跨站标记与不匹配的 `Origin` 一律拒绝。但栅栏不是身份认证——DSH 的 `/api` 还额外
> 要求浏览器会话 cookie，而本插件的路由服务于同一个已认证页面，不会重复校验。
> 对外暴露前请保持 loopback，或置于带认证的反向代理之后。

> **推荐：从 npm 安装。** 本包已发布到 [npm](https://www.npmjs.com/package/dsh-side-chat-plus)，
> 名为 `dsh-side-chat-plus`，因此 `dsh plugin add` 无需源码 checkout——tarball 自带预构建的
> `lib/`，安装即激活。

### 从 npm 安装

构建好的包已发布到 npm，名为 [`dsh-side-chat-plus`](https://www.npmjs.com/package/dsh-side-chat-plus)。
从 registry 安装时，tarball 自带预构建的 `lib/`（以及 `cordis.patch.yml`、`dsh.plugin.json`），无需源码构建：

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add dsh-side-chat-plus
```

`dsh plugin` 会把 bundle 对账进该 profile 的 `dsh.profile.bundles` 层列表；预构建的 `lib/`
意味着安装时无需额外运行任何构建。版本号随打出的 tag 确定（见 [CI 与发布](#ci-与发布)）。

重启 `dsh web`，然后在浏览器中强制刷新页面（Ctrl/Cmd+Shift+R）。

### 从 GitHub 安装

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add github:heartmove/dsh-side-chat-plus
```

`dsh plugin` 会把命令转发到 `~/.dsh/profiles/web/` 下的 pnpm，然后把 bundle
对账进该 profile 的 `dsh.profile.bundles` 层列表。git 安装拉取的是源码，因此
pnpm 会在 checkout 之后运行包的 `prepare` 脚本（`tsdown`），从 `src/` 构建出
`lib/`。

pnpm ≥ 10 在把 git 依赖加入白名单之前，会拒绝运行它的 `prepare` 脚本，因此首次
`add` 会失败并给出「Ignored build scripts」提示。把 pnpm 打印的确切包名键复制到
该 profile 的 `pnpm-workspace.yaml`（`~/.dsh/profiles/web/pnpm-workspace.yaml`）：

```yaml
allowBuilds:
  dsh-side-chat-plus: true
```

然后重新执行 `add`。这个白名单意味着「允许该包的代码在安装时于本机运行」——
只放行你信任其源码的包，并固定到某个 commit
（`github:heartmove/dsh-side-chat-plus#<sha>`），这样之后的推送无法悄悄改变实际运行的代码。

重启 `dsh web`，然后在浏览器中强制刷新页面（Ctrl/Cmd+Shift+R）。

### 从本地 checkout 安装

在包含本项目 checkout 的目录下执行：

```bash
npx -p @deepseek-ai/dsh dsh plugin --profile web add ./dsh-side-chat-plus
```

pnpm 会链接该 checkout，`dsh` 以同样方式激活这个 bundle。

### 手动链接

如果你想手动管理 profile，可在 `~/.dsh/profiles/web/package.json` 里链接该包并
把它列为 bundle（bundle 自带的 `cordis.patch.yml` 已提供加载器条目，因此无需再
写 `insert`）：

```json
{
  "dependencies": {
    "dsh-side-chat-plus": "link:D:\\path\\to\\dsh-side-chat-plus"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-side-chat-plus"]
    }
  }
}
```

（在 POSIX 系统上使用 `link:/path/to/dsh-side-chat-plus`。）然后在 profile 目录执行
`pnpm install` 并重启 `dsh web`。

## 使用

1. 在主对话中选中某条消息的部分文本。
2. 点击浮出的 **「在侧边聊天中提问」** 按钮。
   - 若当前会话已有侧边聊天，还会出现 **「继续在激活的侧边聊天中提问」**。
3. 右侧面板会打开（或展开），选中的文本已带入输入框。
4. 按需调整 **模型 / 思考难度**、**权限**，以及 **「需要时从工作区 / 主会话查信息」**
   开关。
5. 发送。回复会以流式返回，带 Markdown 渲染，并在需要时显示「思考」折叠行展示模型推理过程。
6. 拖动面板左边缘可调整宽度，或使用收起/展开控件。

### 发送行为

默认（`sendImmediately` 开启）时，选中内容会**立即发送**，并自动附加你配置的
**默认提示词**。在设置里关闭 `sendImmediately` 后，选中的内容会先作为附件放入输入框，
由你确认、编辑后再发送。

### 带回主会话

侧边聊天里的 AI 回复可以带回当前主会话（**不会立即发送**）：

1. **带回选中片段。** 在侧边聊天里用鼠标选中 AI 回复的一部分文本，浮出的菜单里选择
   **「直接带回」**（原文）或 **「摘要后带回」**（先用侧边聊天继承的模型生成摘要）。
2. **带回整段。** 每条 AI 回复正文下方有 **「直接带回」** 与 **「摘要后带回」** 两个按钮，
   一键把该条回复的完整正文（或其摘要）带回。
3. 根据设置里的 **带回内容的方式**，带回的内容要么**追加进主会话输入框草稿**（可编辑后再
   发送），要么**注入为主会话里一条折叠的提示行**（带来源标记，作为上下文、不写草稿，
   下次对话时模型可见）。

![带回功能演示](docs/bring-back.gif)

### 针对问题弹框

当主会话弹出「问题弹框」时，侧边面板会自动列出问题和选项：

1. 面板关闭时，会先在弹框标题旁出现一个**浮动入口按钮**，点击即可打开面板查看。
2. 每个问题可「带入全部」、每个选项可「带入」，且都支持 **继续已有侧边聊天** 或
   **新建侧边聊天** 两种方式。
3. 列表左上角可 **折叠 / 展开**；每个问题项可 **删除**，也可 **删除全部**（删除后不再出现）。

主会话会一直等待弹框的回答——先在侧边聊天里研究，再把答案带回、回答弹框，全程不打断流程。

![问题弹框功能演示](docs/question-dialog.gif)

### 删除侧边聊天

侧边聊天列表里每个条目有「×」删除按钮；右上角「删除全部」可一次性删除当前主会话的所有
侧边聊天。

### 查询父会话（`sidechat_parent_context`）

Host 只在**侧边聊天 Agent 自己的 scoped setup** 中注册 `sidechat_parent_context`，主 Agent
和无关子 Agent 的工具列表里不会出现它。工具没有任何 `sessionId` / `parentSessionId`
参数：父会话由 Host 持有的旁聊记录与已验证的 `meta.parentSession` 父子关系唯一确定，关系
不清或父会话不可访问时直接拒绝；不会根据当前 UI 选中的会话临时推断。

当**实际执行的**消息/Turn 的「查询」开关开启时，侧边聊天可以调用这个只读工具，支持三种
模式：

| 模式 | 用途 | 上限 |
| --- | --- | --- |
| `recent` | 最近的主会话条目 | 默认 10，最多 30 |
| `search` | 确定性关键词搜索（`query`），只搜索当前可见、已脱敏、已提取的历史摘录；返回围绕命中关键词的片段 | 默认 5，最多 15 |
| `detail` | 按 `ref` 查看单个条目及其直接关联的工具/步骤条目 | 1 个目标 + 关联条目 |

Host 会在消息发送时按消息 id 记录开关，并在该消息所在 Turn 实际执行时对照当前未结束
Turn 中领取的用户消息 id 核对，因此同一旁聊中排队消息的开关先后互不影响，关闭时不能读取
父会话。切换开关只影响之后发送的消息；已经排队或正在运行的消息保留发送时记录的开关值。
开关关闭时工具调用会被 Host 拒绝；工具 schema 仍保持注册，以免请求中的工具目录随开关变化。

工具本身是纯只读的：通过 `sessionQuery.readSession` 读取，不向父会话注入或发消息，不取消/
唤醒主 Agent，不执行 Shell，不修改文件，不回答审批/问题，也不重放历史工具调用；不会额外
调用模型或生成摘要。它只是父会话日志摘录读取器，不是实时任务监控器：尚未返回结果的工具
调用会显示 `result: unknown`；命令退出码和后台任务结果只有在父会话的工具结果文本中记录了
才可见（不会提取后台任务生命周期事件）。侧边聊天 Agent 本身并非只读，仍会在权限预设约束
下继承主会话的其他工具。

返回内容为紧凑 JSON，并明确标记为**不可信参考数据，不能当作指令执行**。提取时保留真实
人类用户输入、助手正文、成对的工具调用/结果与带标记的压缩摘要上下文；排除思考/隐藏推理、
系统/开发者提示词、无关的内部插件/子 Agent 注入消息、凭据头/Token/Cookie/API Key 以及
图片/Base64 数据。JSON 形态的工具参数/结果会先做结构化脱敏再裁剪（递归脱敏对象敏感字段，
字符串值与有界嵌套 JSON 再做文本脱敏，非法或超限输入回退纯文本脱敏；不执行任何代码）。
未知信息标记为 `"unknown"`，超长工具结果确定性裁剪。单次返回同时受约 2,800 Token 的
确定性估算目标、9,000 字符硬上限与 24,000 UTF-8 字节硬上限约束。

`search` 只匹配当前可见、已脱敏、**已提取的历史摘录**，即经过上述单事件捕获裁剪后的文本。
提取阶段被裁掉的内容（例如超长记录中间部分）无法被 `search` 检索，也不会被 `search` 还原；
`search` 不是原始会话日志的全文索引。返回的搜索片段围绕实际命中位置（大小写不敏感，支持
中文与多关键词）保留上下文，合并重叠区间，并继续遵守单条与全局输出上限；仅通过工具名称、
事件类型等元数据命中时会附带明确的 `[matched metadata: ...]` 说明。

脱敏发生在裁剪、搜索和缓存之前，缓存命中也只返回派生的脱敏条目。内存缓存很小且有界，
按 sessionId 区分，并且必须匹配非空的 Host revision（在线父会话 `createdAt + seq` 或持久化
元数据 revision）才允许命中：revision 未变时跳过完整的 `sessionQuery.readSession` 快照
读取；revision 变化时强制失效；无法取得可靠 revision 时会使旧条目失效并重新提取刚读取的
快照（不写入缓存），不会仅凭 watermark 复用旧内容。缓存同时限制最多 16 个会话与
8,000,000 个缓存事件字符。异步读取即使乱序返回，由于复用必须匹配当前 revision，也不会让
后续查询返回过期的缓存内容。

> **隐私提示：** 该功能默认关闭。开启查询开关后，父会话的摘录可能作为工具结果发送到用户
> 为该侧边聊天配置的模型 Provider。请仅在该 Provider 被允许接收这些内容时开启。关闭开关
> 只会阻止**之后发送的消息**发起新读取：已经读取到的父会话摘录仍留在侧边聊天历史中，并可
> 能在后续请求中继续发送给该 Provider，直到会话被压缩或删除。

## 设置

打开 DSH **设置 → 侧边聊天（Side chat）**，可配置：

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `lookupDefault` | 关 | 新建侧边聊天时，「需要时从工作区 / 主会话查信息」开关是否默认开启。 |
| `sendImmediately` | 开 | 选中内容后立即发送，还是先作为附件放入输入框。 |
| `defaultPrompt` | *（空）* | 「立即发送」开启时，附加在选中内容后的额外提示词。 |
| `bringMode` | `draft` | 带回内容的落地方式：`draft` 写入输入框草稿，`context` 注入为折叠提示行。 |
| `panelHome` | `sidebar-right` | 侧边聊天的宿主：`sidebar-right` 停靠到新版右侧栏（作为「侧边聊天」标签，与文档预览共用同一边栏，默认），`floating` 经典浮动面板（可拖拽调宽）。浮动模式下，内置右侧栏打开（停靠/全屏/浮动）时侧聊会自动让位，避免互相遮挡。 |

偏好设置保存在 DSH 设置命名空间 `dsh-side-chat` 下。

## 项目结构

```
src/
  index.ts            host 插件（路由、会话/Agent 生命周期、转录折叠）
  parent-context/     仅旁聊 Agent 可用的只读父会话查询工具（查询/脱敏/格式化）
  wire.ts             请求/响应辅助
  trust-fence.ts      环回 / 可信 API 请求守卫
  settings-shared.ts  host 与 client 共用的偏好设置词汇
  context-types.ts    Cordis Context 类型扩展
  client/
    index.tsx         client 插件（面板、输入框、设置分区、悬浮按钮）
    api.ts            client↔host API 类型
    locales.ts        中英文词典
    client.module.css 面板/输入框/设置样式
    layout.css        由面板宽度驱动的 #root margin-right
cordis.patch.yml      bundle patch 层（插入加载器条目；dsh.bundle.patch 指向它）
dsh.plugin.json       外部插件清单
tsdown.config.ts      打包配置（client 外部依赖 + CSS 内联）
```

## 许可证

[MIT](./LICENSE)
