# Zotero AI 科研阅读助手

一个面向 **Zotero 10** 的论文阅读侧边栏。你可以一边阅读 PDF，一边把当前页、选中文字或全文材料交给浏览器中的 Gemini、DeepSeek、ChatGPT、Kimi、Claude、Google AI Studio，也可以直接连接兼容 OpenAI / Anthropic 协议的模型 API。AI 的回答会自动回到 Zotero，并在同一篇论文下保留连续对话。

## 效果演示

https://github.com/user-attachments/assets/10eed7ee-1096-41f4-a54a-b4f40a553c52

*完整的问答、公式渲染与页码跳转演示。若内嵌播放器未加载，可[直接打开演示视频](https://github.com/user-attachments/assets/10eed7ee-1096-41f4-a54a-b4f40a553c52)。*

## 它能做什么

- **在 Zotero 内直接对话**：无需来回复制问题和回答，网页 AI 的输出会流式显示在右侧栏。
- **连接现有网页 AI**：复用浏览器里已经登录的 AI 页面，无需为网页模式填写 API Key。
- **选择启动浏览器**：在 Zotero 设置的“科研助手”页面选择系统默认、Chrome、Edge 或自定义路径，不占用侧栏。
- **轻量提问**：普通聊天只带论文标题、问题及当前选文/截图，不自动追加检索摘录；需要原文时使用本页或全文快捷命令。
- **发送当前论文**：提问时勾选「本次附上当前 PDF」，插件会把本地论文上传至所选 AI 网页，等附件就绪后发送问题。
- **连续追问**：同一篇论文保留独立对话；重新打开文献后可恢复侧栏记录。
- **对话时间轴**：Zotero 侧栏和全部六个 AI 网页都提供提问导航，支持悬停预览、点击跳转、当前位置高亮和长按标星；星标在本机保存。
- **快捷阅读**：提供“总结本页、翻译本页、部分总结、全文总结、填充笔记、知识沉淀”等命令。
- **页码联动**：选文和证据保留 PDF 物理页码，可从侧栏跳回原文位置。
- **公式与 Markdown 排版**：标题、列表、表格、代码和 LaTeX 公式直接渲染；复杂分式、求和、上下标和矩阵使用本地 KaTeX MathML 显示。
- **API 直连**：可配置 OpenAI 或 Anthropic 兼容接口，也可从 CC Switch 导入当前配置。
- **MinerU 深度解析（可选）**：对公式多、表格复杂或双栏排版的论文重新解析，成功后本页、全文等取材命令优先使用缓存中的增强文本。

## 工作方式

### 网页 AI 模式（推荐）

```text
Zotero AI 侧边栏 → Zotero 本机端口 → Tampermonkey 脚本
                                     ↓
                   已登录的 Gemini / DeepSeek / ChatGPT 等网页
                                     ↓
                              回答返回 Zotero
```

网页 AI 模式支持 Gemini、DeepSeek、ChatGPT、Kimi、Claude 和 Google AI Studio。对话上下文保留在当前网页会话中；只要继续使用同一个会话页面，就可以连续追问。

### API 直连模式

侧边栏也可以绕过浏览器，直接调用你配置的模型接口。适合已有 API Key、代理网关或 CC Switch 配置的用户。

## 安装

要求：**Zotero 10.0.x**。本版插件为 **0.11.1**，配套网页连接脚本为 **1.2.1**。

| 组件 | 下载 | 用途 |
| --- | --- | --- |
| Zotero 插件 0.11.1 | [下载插件 XPI](https://github.com/daxiaxiong88/zotero-research/releases/download/v0.11.1/zotero-research-0.11.1.xpi) | 在 Zotero 中安装 |
| 网页连接脚本 1.2.1 | [下载网页连接脚本](https://github.com/daxiaxiong88/zotero-research/releases/download/v0.11.1/zotero-research-webai.user.js) | 在浏览器的 Tampermonkey 中安装；API 直连模式不需要 |

[最新版发布页面](https://github.com/daxiaxiong88/zotero-research/releases/latest) · [本版更新说明与已知限制](docs/releases/v0.11.1.md)

**已安装带有效更新源的版本，可直接检查更新**；更早缺少更新地址的旧版，仍需手动安装新版 XPI 和油猴脚本一次。安装后重启 Zotero、刷新 AI 网页。无需清空设置、文献或对话；API 直连用户只更新 XPI。不要把源码压缩包、`.meta.js` 或 `previous-stable` 回滚包当作安装文件。

**网页模式请同时更新插件 0.11.1 和网页脚本 1.2.1，再刷新已打开的 AI 页面。** 已配对的浏览器可以继续使用。首次连接时，请核对网页右下角和 Zotero 科研助手侧栏显示的 8 位配对码。两处相同且确为本人发起时，在侧栏点击确认。遇到陌生请求可点“拒绝配对”。

### 以后如何获得更新

- **Zotero**：已接入原生插件更新源，可在“工具 → 插件 → 齿轮 → 检查更新”检查；是否自动安装遵循你的 Zotero 设置。科研助手侧栏也会每天检查一次，发现新版时显示更新提示，侧栏齿轮菜单中的“检查更新”可立即重查。
- **Tampermonkey**：脚本已包含固定的更新／下载地址，由篡改猴按其设置检查更新。网页脚本还会每天检查一次，在 AI 网页右上角显示可关闭的新版提示，点击“下载更新”进入安装。油猴菜单“检查脚本更新”可随时重查。
- 提醒不打断聊天，同一版本自动提醒一次；断网不影响阅读，也不会误报“已是最新”。需能够访问 GitHub；关闭自动更新、网页冻结或离线时，不保证即时收到提醒。

详见 [更新机制与发布流程](docs/UPDATES.md)。

### 1. 安装 Zotero 插件

1. 下载上方的 `zotero-research-0.11.1.xpi`。
2. 打开 Zotero，进入“工具 → 插件”。
3. 点击右上角齿轮，选择“从文件安装插件”。
4. 选择下载的 XPI，按提示完成安装并重启 Zotero。
5. 在“设置 → 高级”中开启“允许此计算机上的其他应用程序与 Zotero 通信”。

### 2. 安装网页连接脚本

只有使用“网页 AI 模式”时需要这一步。

1. 在 Chrome 或 Edge 中安装并启用 Tampermonkey。

   <img width="1028" height="425" alt="Tampermonkey 配置示意" src="https://github.com/user-attachments/assets/d395c165-9f26-413c-8ebc-7168cab48546" />

2. 点击上方的“下载网页连接脚本”，在 Tampermonkey 中安装；若浏览器只下载文件，可在 Tampermonkey 编辑器中粘贴文件全文并保存。
3. 如果以前装过，请更新原脚本，不要同时保留多个副本。确认脚本版本为 **1.2.1**。
4. 打开并登录任一支持的 AI 网站；更新脚本后刷新已打开的 AI 页面，不必清空原有网页对话。
5. 打开科研助手侧栏，核对两处配对码后，在侧栏点击确认。网页右下角和侧栏均显示“已连接”后再提问。

## 使用

### 第一次对话

1. 在 Zotero 个人库中打开一篇带本地 PDF 附件的文献（群组库、独立 PDF 条目暂不支持）。
2. 打开右侧的“科研助手”面板。
3. 在提供方下拉框中选择 Gemini、DeepSeek、ChatGPT 等网页 AI。
4. **点击侧栏的“打开网页”按钮启动浏览器**。登录后，首次使用需在侧栏核对配对码并确认，随后等待“已连接”。
5. 输入问题。需要发送论文原件时，勾选「本次附上当前 PDF」，再按 **Enter** 发送。侧栏会显示读取、上传与就绪状态。勾选只对这一次提问生效。
6. 回答会自动显示在 Zotero 的“AI 对话”区域，直接继续输入即可追问。

### 选择和启动浏览器

进入 **Zotero 设置 → 科研助手 → 网页 AI 浏览器**（与 API、MinerU 配置在同一页），选择后点“保存浏览器设置”：

- **系统默认**：严格跟随系统默认浏览器，不再优先找 Chrome，不附加启动参数。
- **Chrome / Edge**：Windows 自动查找常见安装位置，使用现有用户配置；找不到明确选中的浏览器会提示错误，不擅自换成另一个。
- **自定义路径**：填写浏览器可执行文件的绝对路径，不附加参数。Windows 使用 `.exe`；macOS 填写 `.app` 内的可执行文件。保存前检查文件，不使用 shell 拼接命令。Chrome / Edge 自动定位目前仅支持 Windows，其他系统可使用系统默认或自定义路径。

保存后下次“打开网页”或未连接时首次发送即生效，无需重启 Zotero。**不会强制切换已连接的网页**；需要换浏览器时，先在原网页的油猴菜单断开，再打开新浏览器并连接。目标浏览器须安装油猴和配套脚本；能启动某浏览器不等于其网页联动已完整验证。

未配置时保留原行为：Windows 优先 Chrome，找不到才走系统默认；其他系统默认走系统浏览器。插件不修改系统默认浏览器，也不关闭已有窗口。

- Windows 的 Chrome / Edge（含自定义路径中的 `chrome.exe` / `msedge.exe`）会携带 `--disable-backgrounding-occluded-windows`，减少窗口被完全遮挡后的后台暂停。**若该浏览器已在运行**，新参数不会改变旧进程；需先保存工作、正常退出其全部窗口，再从侧栏打开。系统默认模式不附加该参数。
- 网页未连接时首次发送问题也会自动请求启动所选浏览器；已有连接时不另外打开页面。
- 网页已连接时，提问、选文翻译和快捷命令会发到当前对话。想回到这篇论文之前的对话，可以点“返回上次”。仅浏览其他对话不会改写保存的地址。
- 如果目标对话在另一个标签页，请在那个页面的篡改猴菜单中点“连接 Zotero”。

### 快捷命令

常用命令直接显示，其余收在“更多”中。快捷命令独立发送，保留输入框草稿、截图和本轮 PDF 勾选。字号、检查更新和插件设置在侧栏右上角的齿轮菜单里。

| 命令 | 作用 |
| --- | --- |
| 总结本页 | 总结当前正在阅读的 PDF 页面 |
| 翻译本页 | 按顺序翻译当前页，保留术语、数字、单位和公式 |
| 部分总结 | 总结当前选中的原文，并解释它与全文的关系 |
| 全文总结 | 按问题、方法、结果、结论和局限生成结构化概览 |
| 填充笔记 | 生成适合粘贴进 Zotero 笔记的 Markdown |
| 上传材料 | 勾选本轮 PDF 并定位到提问框，发送问题时上传 |
| 知识沉淀 | 把本篇论文的问答整理成知识点、方法、困惑和待追问问题 |
| 深度解析 | 调用本机 MinerU 重新解析全文、公式和表格 |

### 使用选文

在 PDF 中选中文字后，点选区旁的“发送到科研助手”。在选文卡片上可直接翻译、解释、总结或追问。点击选文页码或回答中有下划线的页码可跳回 PDF。只有当前附件实际提供的选文或摘录页码可跳转。

### 切换或清空对话

- 每篇论文有各自的侧栏记录，切换文献不会混在一起。
- 切换论文后，如果当前对话刚用于另一篇论文，可点“用当前对话”继续讨论，或点“切到本文”打开这篇论文上次的对话。选好后再发送。
- 点“新对话”保留前面的记录，后续 API 提问和知识沉淀从新一轮开始。网页模式会同时打开一个新会话。
- 在齿轮菜单里点“删除本篇记录”会清除本机问答，网页对话仍在。发送下一问、切换文献或关闭侧栏前可以撤销删除。
- 等回答时可以先写下一问。往上查阅历史时，侧栏保持阅读位置，点“回到最新回答”恢复跟随。
- 完整回答可以复制 Markdown、写入子笔记或重新提问。中断的回答可以编辑重试，原附件需重新确认。

### 对话时间轴

Zotero 时间轴贴在**对话区左侧留白**，在可见回答阅读区垂直居中；圆点紧凑排列，不跨越顶部快捷命令或底部输入框。预览向右展开，侧栏缩放、滚动时保持对齐。AI 网页的时间轴仍位于右侧。每个圆点对应一次提问：悬停看问题，点击跳转，长按约半秒标星；键盘聚焦节点后可按 `S` 标星、上下键移动。顶部的 `⋮` 可收起或展开，网页也可从油猴菜单切换显示。

侧栏星标跟随这篇文献的本机存档，网页星标按网站与会话保存；两边独立，不会互相覆盖。网页导航仅索引当前已加载的消息；网站尚未加载或已虚拟化卸载的历史，需要先在网页滚动加载。详见 [时间轴使用与边界](docs/CONVERSATION_TIMELINE.md)。

## 配置 API 直连（可选）

1. 打开“Zotero → 设置 → 科研助手”。
2. 在“API 直连”中选择接口协议：自动、OpenAI 兼容或 Anthropic 兼容。
3. 填写 Base URL、模型名称和 API Key；也可以点击“从 CC Switch 导入”。
4. 点击“测试连接”，成功后点击“保存 API 设置”。
5. 回到侧边栏，在提供方中选择“API 直连”即可使用。

API 模式的「附带全文 PDF」当前仅支持 Anthropic 兼容协议，所选模型也必须支持 PDF。网页和 API 模式的 PDF 传输上限均为 32 MiB。OpenAI 兼容协议可使用提取文本和粘贴的截图。

## 配置 MinerU（可选）

1. 先在本机安装 MinerU、对应模型权重及可用的 PyTorch 环境。
2. 打开“Zotero → 设置 → 科研助手”。
3. 填写 `mineru.exe` 路径和本地模型目录，点击“保存 MinerU 设置”。
4. 打开论文，点击侧边栏“深度解析”。
5. 解析成功后无需重复操作；该文献后续问题会自动读取缓存结果。

缓存位于 Zotero 数据目录下的 `zotero-research-mineru/`。例如 Zotero 数据目录是 `D:\Zotero\paper`，缓存就是 `D:\Zotero\paper\zotero-research-mineru`。

## 常见问题

### 侧边栏没有内容

确认安装的是最新版 XPI，重启 Zotero 后重新打开“科研助手”面板。若仍为空，在“工具 → 插件”中停用再启用本插件。

### 一直显示“等待网页连接”

请检查 Zotero 是否运行、是否允许其他应用通信、脚本是否已更新并启用。刷新支持的网页，或从篡改猴菜单点“连接 Zotero”。看到配对码时，在侧栏核对并确认。换浏览器、换配置文件或清除脚本存储后需重新配对。要撤销授权，可在“设置 → 科研助手”中点“取消所有浏览器配对”。

### 网页收到问题但没有自动发送

先核对网页草稿和附件。如果问题已经填好，手动点击网页的发送按钮即可，无需回侧栏重复发送。若网页已经收到问题，请留在该对话等待回传。脚本检测到传输中断时会保留片段并提示重试。

### ChatGPT 把长文本变成附件后提示输入失败

请确认油猴脚本已更新至 **1.2.1** 并刷新 ChatGPT 页面。当前脚本能识别本轮新增的“已粘贴的文本”附件，等待其就绪后继续发送；普通短文本和截图发送保持原有方式。若上次失败的文本附件仍留在网页输入区，先手动发送或移除它，再重试，避免叠加旧草稿。

### ChatGPT 已答完，侧栏仍显示原始 Markdown 并持续等待

网页脚本 **1.2.1** 收到本轮完整网络回答和响应流结束标记后，正文稳定 1.5 秒即可完成回传并开放追问，无需等待页面重绘、旧工具栏或停止按钮更新。仅有消息级结束标记时仍等待传输关闭，防止回答断尾；没有有效网络正文时保留页面读取后备。请更新油猴中的原脚本、保存并刷新 ChatGPT 页面。

### Gemini 问题留在输入框，没有自动发送

网页脚本 **1.2.1** 通过粘贴事务将完整问题提交给 Gemini 编辑器，等待编辑器确认内容后点击发送。页面显示出文字但编辑器仍为空时，不再误判录入成功；无关停止按钮、请求或历史节点重建也不会被认成已经发送。更新原油猴脚本并刷新 Gemini 即可生效。

### DeepSeek 网页完整，但侧栏少了内容

请更新网页脚本至 **1.2.1**，刷新 DeepSeek 后重新提问。当前脚本会重建完整的回答片段序列，分别处理思考和正文，不再只取首个片段或因中途状态更新而丢段。只更新 XPI 无法替换旧网页脚本；更新也不会自动改写之前已经截短的本机记录。

### 公式仍显示为 LaTeX 原文

当前插件内置离线 KaTeX，支持 `$...$`、`$$...$$`、`\(...\)` 和 `\[...\]`。请先确认 XPI 和油猴脚本都与上方下载版本一致；语法不完整的公式会保留原文，避免错误排版。

公式本身过宽时可在公式区域内横向滚动，普通正文仍会随侧栏宽度自动换行。ChatGPT 回答优先提取原始 LaTeX，并尝试渲染标记为 `latex`、`tex`、`math` 的纯公式代码块；完整 LaTeX 文档和普通程序代码保持原样。

ChatGPT 的内部 `filecite` 标记会在实时回传和恢复本机对话时自动清理。若旧记录已经缺少正文或公式结构，更新不会凭空补全，需重新提问。

## 开发与测试

```powershell
npm install
npm run build:userscript
npm run check:userscript
npm run test:js
npx playwright install firefox
npm run test:gecko
uv run python -m pytest
uv run --locked ruff check src tests scripts
uv run --locked --isolated --python 3.11 python -m mypy src
uv run python scripts/build_addon.py
uv run python scripts/build_release_metadata.py
uv run python scripts/build_release_metadata.py --check
```

更完整的操作细节见 [Zotero 10 使用指南](docs/USAGE_ZOTERO10.md)。

本版改进、已执行的测试及尚需真实网页验收的项目见 [当前发布说明](docs/releases/v0.11.1.md)。安装文档中的版本和下载链接由 `tests/test_installation_docs.py` 检查，发布新版本时需同步更新。

时间轴交互参考 [Reborn14/chatgpt-conversation-timeline](https://github.com/Reborn14/chatgpt-conversation-timeline)（MIT），本项目针对 Zotero 与六个平台独立实现了共享导航组件；没有照搬其三个站点的完整扩展或 React 内部状态读取逻辑。

## 许可证

本项目以 **GNU General Public License v3.0 or later** 发布，完整条款见 [LICENSE](LICENSE)。

```
Copyright (C) 2026 Zhiheng Xiong <daxiaxiong88@gmail.com>

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.
```

如果你是分发本项目的衍生版本（包括打包进 Zotero 插件后对外发布），需同样以 GPL-3.0 或兼容许可证开放源码。仅在本机自用而不分发，不受此约束。
