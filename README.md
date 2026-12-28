# Skill Hub（技能目录链接管理）

在 Obsidian 里统一管理本机**任意多个位置**的 Skill 目录，并把每个 Skill 以符号链接（Windows 下为目录联接 junction）分发到各个 Agent 读取技能的目录。源文件始终留在原处，不复制、不搬动。

> 项目仓库：[qwq2020/skill-hub](https://github.com/qwq2020/skill-hub) · 作者：SN

```
D:\projects\a\skills\review\      →  ~/.claude/skills/review、~/.agents/skills/review
D:\projects\single\my-skill\      →  ~/.claude/skills/my-skill（它自己含 SKILL.md，本身就是一个 Skill）
```

每个来源目录可以单独设置要分发到哪些 Agent 目录（例如只给某一个 Claude Code 配置目录），修改 Skill 后所有已链接的 Agent 立刻看到变化。

## 安装

1. **本地构建版**：运行 `npm install && npm run build`，把生成的 `main.js`、`manifest.json`、`styles.css` 放进库的 `.obsidian/plugins/skill-hub/`，重启 Obsidian 后在「第三方插件」里启用。
2. **从仓库安装**：在 [qwq2020/skill-hub](https://github.com/qwq2020/skill-hub) 下载 Release 中的 `main.js`、`manifest.json`、`styles.css` 放入上述目录；也可以用 [BRAT](https://obsidian.md/plugins?id=obsidian42-brat) 添加仓库 `qwq2020/skill-hub`。

> 本版本使用设置格式版本 3，且插件标识已改为 `skill-hub`。如果该库装过旧版，请先备份或删除旧数据（本插件对应的路径为 `.obsidian/plugins/skill-hub/data.json`），启用后按下面的说明重新添加「技能目录」并设置「Agent 目录」。

## 界面里能做什么

在 **设置 → Skill Hub** 中，从上到下依次是：

### 1. 同步

- 总开关决定插件是否维护链接。**关闭时不会创建或删除任何链接**，可以先配置再开启。
- 首次开启、点 **「预览」** 或执行命令 **「预览变更」** 时，会先列出这次会创建的链接、会取消的链接、以及冲突和跳过原因，确认后才会改动磁盘。
- 关闭设置窗口时，本次在设置里做的修改会直接生效（不弹预览）；想先确认可以先点「预览」。
- **「立即同步」** 立刻执行一次同步并弹出结果通知。

### 2. 技能目录（来源）

点右上角 **「添加目录」** 可以添加任意多条来源路径，每条路径右侧的垃圾桶按钮可以随时删除它；路径右侧的淡紫色文件夹按钮可以直接打开这一行填写的来源目录本身。

- **两种形态都支持**：
  - **单个 Skill**：目录本身含 `SKILL.md` —— 这个目录就是一个 Skill，链接名取目录名，不再扫描它的子目录。
  - **技能集合**：目录本身没有 `SKILL.md` —— 它的每个直接子文件夹各算一个 Skill（跳过 `.` 开头的隐藏文件夹）。
- **识别徽章**：每条路径下方会即时显示识别结果，例如 `单个 Skill · 含 SKILL.md`、`技能集合 · 找到 N 个 Skill`、`技能集合 · 找到 0 个 Skill`、`请输入目录路径`、`找不到该目录`、`无法读取：…`。填错路径或忘放 `SKILL.md` 时一眼就能看出来。
- **仅识别含 SKILL.md 的文件夹**：默认开启；关闭后，技能集合目录下的每个非隐藏直接子文件夹都会被当作 Skill。
- **路径写法**：可以用 `~` 开头，也支持环境变量 `$NAME` 或 `${NAME}`；`$` 本身是目录名的一部分时写成 `$$`。目录还不存在时暂时跳过，创建后自动识别；环境变量不存在时会在同步和预览中报告并跳过。
- 每个来源路径下方自带 **「分发到」** 路由：
  - **所有 Agent 目录（含以后新增的）**：包括以后新加的 Agent 目录；也可以取消勾选其中某几个。
  - **仅选中的 Agent 目录**：只发给勾选的目录，以后新增的 Agent 目录不会自动收到。
- 删除某个技能目录后，本插件为它创建的链接会被清理；源目录里的 Skill 文件不会被删除或改动。

### 3. Agent 目录（分发路径）

点 **「添加目录」** 可以手动添加，也可以从 **「电脑上发现的目录」**（本机发现但还没加入的 Claude Code 配置目录、`~/.agents/skills`、Antigravity 的 `~/.gemini/config/skills`）点「添加」。发现的目录不会自动加入；不想要的建议可以点忽略，之后也可以点眼睛图标恢复显示。

每个 Agent 目录有类型、路径、名称和启用开关，可以随时编辑路径或移除（移除时会清理该目录下由本插件创建的链接）。每行左侧的淡紫色文件夹按钮可直接打开这一行填写的目录本身：Claude 配置目录打开配置目录（如 `~/.claude`），不会跳转到它下面的 `skills` 子目录；「电脑上发现的目录」也已提供同款打开按钮。

- **Claude 配置目录**：填 Claude Code 的配置目录（例如 `~/.claude` 或 `~/.claude-work`），链接会自动建到它下面的 `skills` 子目录。若该配置目录存在但还没有 `skills` 子目录，设置行会出现 **「创建 skills 子目录」** 按钮。
- **技能目录**：Agent 直接读取技能的目录，链接就建在这里，例如 `~/.agents/skills`。

两个 Agent 目录如果实际指向同一个文件夹（包括通过符号链接到达，例如 `~/.claude/skills` 指向 `~/.agents/skills`），会共享同一套链接，设置里也会提示「与「…」是同一目录」。

### 4. Skill 列表

列出当前所有来源目录中识别到的 Skill，并显示其完整路径。每个 Skill 默认 **「跟随所在目录」** 的分发规则；也可以改成 **「单独设置」**，为这一个 Skill 单独勾选 Agent 目录。每个 Skill 左侧有两个淡紫色按钮：**文件夹按钮**打开这个 Skill 自己的文件夹；**文档按钮**在新标签页中打开这个 Skill 自己的 `SKILL.md` 并关闭设置面板（库内与库外文件都支持，库外文件需要桌面版 Obsidian 1.14 或更高版本）。

单独设置按 Skill 的绝对路径记录：
- 在 Obsidian 库内对 Skill 文件夹改名时，单独设置会跟着更新。
- 在库外用资源管理器 / git 等改名时，旧路径的单独设置会保留；旁边出现的新 Skill 会暂不分发，直到你在设置里点 **「用于 新名字」** 把设置交给它，或点垃圾桶忽略。
- 如果想彻底阻止某个目录收到某个 Skill，更稳妥的做法是停用那个 Agent 目录，或把来源设为「仅选中的 Agent 目录」；单独设置不会自动作用于以后新增的目录。

## 同步时机

- Obsidian 启动时同步一次；关闭 Skill Hub 设置窗口时同步一次；也可以手动点「立即同步」或运行命令。
- **库内的技能目录**：在 Obsidian 里新建、改名、移动、删除 Skill 文件夹，或对来源目录及其上级目录改名，都会自动触发同步；来源路径和单独设置会跟着更新。
- **库外的技能目录**：不做定时轮询（避免无谓扫描磁盘）。在这些位置改动 Skill 后，关闭设置窗口、点击「立即同步」或重启 Obsidian 即可同步。
- 每次同步后会记录本插件实际管理的链接。改名或移动 Obsidian 库后重新打开，插件会修复那些指向旧位置的链接（移动库之前最好先同步一次）。

## 多个 Claude Code 配置目录

Claude Code 只读取自身配置目录下的 `skills`。如果你用不同的配置目录运行 Claude Code（例如 `CLAUDE_CONFIG_DIR=~/.claude-work claude`）：

1. 在「Agent 目录」里添加这个配置目录（从建议列表点「添加」，或手动添加并选类型「Claude 配置目录」），例如起名 `Claude Code（work）`。
2. 把只给这个配置目录用的 Skill 放在一个单独的来源目录里，在它的「分发到」下拉选「仅选中的 Agent 目录」，只勾选这个配置目录。
3. 或者只为某个 Skill 改为「单独设置」。

从 Obsidian 图标或开始菜单启动时，通常读不到只在 shell 配置文件里设置的环境变量，所以在路径里直接写目录，而不是写 `$CLAUDE_CONFIG_DIR`。

## 各 Agent 读取哪些目录

- Codex、Cursor、GitHub Copilot、Gemini CLI、OpenCode 以及大多数其他 Agent 读取 `~/.agents/skills`。
- Claude Code 只读取它自己配置目录下的 `skills`。
- Cursor、OpenCode 会同时读 `~/.agents/skills` 和 Claude 目录，所以可能会把同一个 Skill 列出两次。
- Antigravity 不读上面两个位置：它的 agent（`agy`，包括由 T3 Code 启动时）读取 `~/.gemini/config/skills`（设置了 `$GEMINI_HOME` 时为 `$GEMINI_HOME/config/skills`），需要单独添加这个目录。
- 只有确认某个 Agent 两个目录都不读时，才额外添加其他目录，否则它可能会重复列出同一个 Skill。

## 安全说明

本插件会在 Obsidian 库外创建、删除符号链接，但只动自己创建的链接：

- **只删除自己创建的链接**：链接名与它指向的 Skill 文件夹同名，并且满足以下任意一条：
  - 是之前同步记录在案、且指向同一位置的链接；
  - 指向当前某个来源目录识别到的 Skill 文件夹；
  - 是一条失效链接，且它指向某个来源目录本身或其直接子文件夹位置（说明该 Skill 在库外被改名或删除）。
- **其他情况一律保留并报告原因**，例如：指向项目中非 Skill 文件夹的链接、指向别的项目的链接、被手工改指向别处的链接、真实文件夹或文件、未记录的失效链接。冲突会说明原因并跳过，不会强行覆盖。
- **大小写**：在不区分大小写的磁盘卷（Windows、macOS 默认）上，两个仅大小写不同的 Skill 同名会被报告为冲突，避免链接失败；之前已链接的那个保留。
- **无法读取的文件夹**：报冲突并保持原样，已有记录的链接不会丢失。
- **不改动源文件**：不会删除或移动任何来源目录和 Skill 文件；唯一会新建的文件夹是 Claude 配置目录下缺失的 `skills` 子目录（需要你点「创建 skills 子目录」）。
- 命令面板里的 **「移除本插件创建的所有链接」** 会移除本插件创建的全部链接并关闭同步；卸载插件前建议先执行一次。
- 仅支持桌面端。Windows 上使用目录联接（junction），无需管理员权限。

## 开发

```
npm install
npm run dev      # 监听并构建 main.js
npm test         # node --test test/*.test.ts
npm run lint     # eslint .
npm run build    # tsc --noEmit + esbuild 生产构建
```

- `src/sync.ts` 通过一个小型文件系统接口规划链接变更，`test/plan.test.ts` 与 `test/edge-cases.test.ts` 用内存假文件系统覆盖多来源发现、路由、冲突与所有权；`test/sync.test.ts` 用真实符号链接测试同步与清理；`test/plugin.test.ts` 用打桩的 Obsidian 宿主测试插件入口与事件；`test/settings.test.ts` 驱动设置界面的主要交互。
- `design/settings-redesign.html` 是本次设置界面的单文件可交互设计稿，可用浏览器直接打开查看。