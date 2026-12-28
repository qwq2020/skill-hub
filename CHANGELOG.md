# Changelog

## Unreleased

### Added

- 多来源技能目录：可以添加任意多条本机任意位置的技能目录，随时增删。目录自身含 `SKILL.md` 时识别为单个 Skill，否则其每个直接子文件夹各算一个 Skill；来源路径的识别状态（单个 Skill / 技能集合 / 找不到目录 / 无法读取 / 待填写）以徽章实时显示在卡片上。
- 每个来源目录自带分发路由（所有 Agent 目录（含以后新增的） / 仅选中的 Agent 目录 + 目标复选框），去掉 Groups；单个 Skill 仍可「单独设置」覆盖所在目录的路由。
- Agent 目录继续支持 Claude 配置目录与技能目录两种类型，可在设置中自由添加、编辑、开关和移除；同名/同路径冲突沿用原有提示。
- Suggested folders include Antigravity's `~/.gemini/config/skills` when it exists: Antigravity reads neither `~/.agents/skills` nor Claude Code's folders. Added from the suggestion, it is named **Antigravity**.
- 设置面板新增「打开目录」按钮（淡紫色文件夹图标）：技能目录卡片、Agent 目录（含「电脑上发现的目录」）以及 Skill 列表的每一项都可一键在系统文件资源管理器中打开对应目录本身。Claude 配置目录打开配置目录本身，不跳转到其下的 `skills` 子目录；路径为空、解析失败或目录不存在时给出提示，不自动创建目录。
- Skill 列表每一项新增文档按钮（淡紫色文件图标）：在 Obsidian 新标签页中打开该 Skill 自己的 `SKILL.md` 并关闭设置面板；支持库内文件与库外文件（依赖 Obsidian 1.14+ 的外部 Markdown 能力）。文件不存在或当前版本不支持时给出提示，不创建文件。

### Changed

- 项目标识整体切换为当前仓库：插件 id `skill-hub`、显示名 `Skill Hub`、npm 包名 `skill-hub`，作者 `SN`，仓库地址 `https://github.com/qwq2020/skill-hub`；插件内部类名、CSS 类名前缀（`skill-hub-*`）、通知与设计稿标题一并更新。安装目录与设置数据位置改为 `.obsidian/plugins/skill-hub/`。
- 设置界面以及预览、通知、冲突原因、命令名和默认 Agent 目录名称全部改为中文。
- 插件不再依赖 Obsidian 库内的固定 `skills/` 目录；来源目录可位于库内或库外。库内来源的改名/移动通过库事件跟随更新路径与单独设置；库外来源不做定时轮询，在启动、关闭设置窗口或手动同步时处理。
- 链接所有权收窄为：已记录的链接、指向当前已列出 Skill 的链接，以及指向来源根或其直接子位置且已失效的断链；其余外部链接、真实文件/文件夹均保留并报告原因。
- 设置格式升级为 version 3（`sources` 替代 `skillsFolder` + `groups`）。不迁移 1.x 旧设置：旧版 `skillsFolder` 与 `groups` 配置不再读取，需重新添加技能目录。

### Removed

- 移除库内固定 `skills/` 目录设置、Groups，以及 1.0/2.0 设置迁移与兼容代码。

## 1.1.0

### Added

- Claude profiles: an agent folder can be a Claude Code config folder (`~/.claude`, or any folder used with `CLAUDE_CONFIG_DIR`), linked into its `skills` subfolder. Each agent folder has a name, and settings offer to create a missing `skills` folder in a profile.
- Suggested folders: Claude Code config folders found on this computer are listed with an **Add** button. Nothing is added automatically, and suggestions can be dismissed.
- Routing: each group goes to all folders, including ones added later, or only to the selected folders. A single skill can override its group with its own folders.
- When a skill with its own folders disappears (for example renamed outside Obsidian), new skills next to it are held back, linked nowhere, until its choice is handed to one of them or forgotten in settings.
- Environment variables (`$NAME`, `${NAME}`) in folder paths, and `$$` for a `$` that is part of a folder name. A folder whose variable is not set is skipped and reported in notices and the preview.
- **Preview** button and **Preview changes** command: a dry run of the next sync, grouped by folder.
- Removing a folder from the list, or changing its path, removes the links recorded there on the next sync.
- Notices and the preview name the folder each change belongs to, and skipped entries say why, including links that already reach the skill through another link and broken links the plugin did not create.

### Changed

- New installs start with `~/.agents/skills` and the `~/.claude` profile. Every folder, including the defaults, can now be edited or removed.
- Two folders that reach the same place, also through a symlink, share one set of links instead of failing or undoing each other.
- Links the plugin owns are narrower: a link named after the folder it points to, where that folder is a skill folder of this vault, is gone, or the link was recorded. Links into a vault nested inside this one and other hand-made links into the vault are left alone. A `.obsidian` folder in the skills folder, a group folder or a folder above them does not make them a nested vault.
- On volumes that ignore letter case, skills whose names differ only in case are reported as a clash, and the one already linked keeps its link. A case-only rename is relinked in one sync.
- A folder that cannot be read is reported and left unchanged, and its recorded links are kept.
- Removing one folder in settings removes only the links in that folder.
- Settings are stored in a new format (version 2), written with the first change or sync record rather than on load. Settings from 1.0 are converted without changing any links: `~/.claude/skills` becomes the `~/.claude` profile, other folders keep their paths (a `$` in a path that 1.0 could link into stays part of the folder name), and group exclusions stay exclusions. Version 1.0 finds no folders in the new format and does nothing.

## 1.0.2

- Windows: compare junction paths consistently, so links are recognised across path spellings.

## 1.0.1

- Follow renames and moves of the skills folder, groups and their parent folders.
- Record managed links, so they are repaired after the vault is renamed or moved.

## 1.0.0

- First release: link vault skill folders into agent skill folders, with groups and a preview before sync is turned on.
