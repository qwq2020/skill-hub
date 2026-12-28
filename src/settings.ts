import * as path from "path";
import { App, Modal, PluginSettingTab, Setting } from "obsidian";
import type SkillHubPlugin from "./main.ts";
import { unlinkedClaudeConfigs, unlistedAgentFolders } from "./discover.ts";
import {
	type Routing,
	type Source,
	type Target,
	type TargetKind,
	claudeLabel,
	forgetTarget,
	resolveTarget,
	routes,
	setMode,
	setRoute,
	targetFor,
} from "./model.ts";
import { folderKey, literalPath, resolvePath, tildify } from "./paths.ts";
import { type SourceInfo, effectiveRouting, heldSkills, listSkills, scanSource } from "./sync.ts";

export type { Settings } from "./data.ts";

const KIND_NAMES: Record<TargetKind, string> = {
	claude: "Claude 配置目录",
	folder: "技能目录",
};

const MODE_NAMES: Record<Routing["mode"], string> = {
	all: "所有 Agent 目录（含以后新增的）",
	only: "仅选中的 Agent 目录",
};

const showKey = (key: string, home: string): string => tildify(key.split("/").join(path.sep), home);

export class SkillHubSettingTab extends PluginSettingTab {
	private plugin: SkillHubPlugin;

	constructor(app: App, plugin: SkillHubPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private get settings() {
		return this.plugin.settings;
	}

	private get ctx() {
		return this.plugin.ctx;
	}

	private async save(redraw = false) {
		await this.plugin.saveSettings();
		if (redraw) this.display();
	}

	/** Adds a purple highlight icon button in the row's action area. */
	private addHighlightButton(setting: Setting, icon: string, tooltip: string, action: () => void | Promise<void>) {
		setting.addExtraButton((button) => {
			button.setIcon(icon).setTooltip(tooltip).onClick(action);
			button.extraSettingsEl.addClass("skill-hub-open-btn");
		});
	}

	/** Adds a folder button that opens the configured path itself, without resolving agent subfolders. */
	private addOpenButton(setting: Setting, folder: () => string, tooltip: string) {
		this.addHighlightButton(setting, "folder-open", tooltip, () => this.plugin.openDirectory(folder()));
	}

	// Edits are applied when the settings window closes, so half-typed paths never touch the disk.
	hide() {
		this.plugin.sync();
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("同步")
			.setDesc(
				"把技能链接维护到下方各个 Agent 目录里。开启同步时会先展示所有变更。关闭设置窗口时，以下修改会直接生效（不弹预览），可先点「预览」确认。",
			)
			.addToggle((toggle) =>
				toggle.setValue(this.settings.enabled).onChange((on) => {
					if (!on) {
						this.settings.enabled = false;
						return void this.save();
					}
					this.plugin.preview(() => this.display());
				}),
			)
			.addButton((button) =>
				button
					.setButtonText("预览")
					.setTooltip("查看本次同步会做哪些变更，但不实际改动")
					.onClick(() => this.plugin.preview(() => this.display())),
			)
			.addButton((button) => button.setButtonText("立即同步").onClick(() => this.plugin.sync(true)));

		this.displaySources(containerEl);

		new Setting(containerEl)
			.setName("仅识别含 SKILL.md 的文件夹")
			.setDesc("文件夹里没有 SKILL.md 时，暂不把它当作 Skill。")
			.addToggle((toggle) =>
				toggle.setValue(this.settings.requireSkillMd).onChange(async (value) => {
					this.settings.requireSkillMd = value;
					await this.save();
				}),
			);

		this.displayTargets(containerEl);
		this.displaySuggestions(containerEl);
		this.displaySkills(containerEl);
	}

	private displaySources(containerEl: HTMLElement) {
		const heading = new Setting(containerEl)
			.setName("技能目录")
			.setDesc(
				"你统一管理和分发的技能所在目录，可以在本机任意位置。目录本身含 SKILL.md 就算一个 Skill；否则它的每个直接子文件夹各算一个 Skill。路径可以用 ~ 开头，也支持环境变量。",
			)
			.setHeading();
		heading.addButton((button) =>
			button.setButtonText("添加目录").onClick(async () => {
				this.settings.sources.push({ path: "", routing: { mode: "all", except: [] } });
				await this.save(true);
			}),
		);
		if (!this.settings.sources.length) return;

		const list = containerEl.createDiv({ cls: "skill-hub-sources" });
		for (const source of this.settings.sources) this.displaySource(list, source);
	}

	private displaySource(containerEl: HTMLElement, source: Source) {
		const card = containerEl.createDiv({ cls: "skill-hub-source" });
		let refreshStatus = () => {};

		const head = new Setting(card);
		head.settingEl.addClass("skill-hub-source-head");
		head.addText((text) => {
			text
				.setPlaceholder("D:\\projects\\my-skills  或  ~/skills/my-skill")
				.setValue(source.path)
				.onChange(async (value) => {
					// Keep the raw text while typing so spaces can be entered; scanning trims it.
					source.path = value;
					refreshStatus();
					await this.save();
				});
			text.inputEl.addClass("skill-hub-source-path");
		});
		this.addOpenButton(head, () => source.path, "打开这个目录");
		head.addExtraButton((button) =>
			button
				.setIcon("trash")
				.setTooltip("移除这个技能目录及其链接")
				.onClick(async () => {
					this.settings.sources.remove(source);
					await this.save(true);
					this.plugin.sync();
				}),
		);

		refreshStatus = this.displaySourceStatus(card, source);

		const routingBox = card.createDiv({ cls: "skill-hub-routing" });
		const routingSetting = new Setting(routingBox)
			.setName("分发到")
			.setDesc(this.routingHint(source.routing))
			.addDropdown((dropdown) =>
				dropdown
					.addOptions(MODE_NAMES)
					.setValue(source.routing.mode)
					.onChange(async (mode) => {
						source.routing = setMode(source.routing, mode as Routing["mode"], this.targetIds());
						await this.save(true);
					}),
			);
		this.targetCheckboxes(routingSetting.descEl, source.routing, (routing) => (source.routing = routing));
	}

	private displaySourceStatus(containerEl: HTMLElement, source: Source): () => void {
		const meta = containerEl.createDiv({ cls: "skill-hub-source-meta" });
		const badge = meta.createSpan({ cls: "skill-hub-badge" });
		const note = meta.createSpan({ cls: "skill-hub-source-note" });
		const refresh = () => {
			const status = this.sourceStatus(scanSource(source, this.settings.requireSkillMd, this.ctx));
			badge.className = `skill-hub-badge${status.tone ? " skill-hub-badge-" + status.tone : ""}`;
			badge.setText(status.text);
			note.setText(status.note);
		};
		refresh();
		return refresh;
	}

	private sourceStatus(info: SourceInfo): { text: string; tone: string; note: string } {
		switch (info.state) {
			case "empty":
				return { text: "请输入目录路径", tone: "empty", note: "含 SKILL.md 则为单个 Skill，否则按直接子文件夹扫描。" };
			case "error":
				return { text: `无法读取：${info.error}`, tone: "warn", note: "已跳过该目录；修正后会自动重新识别。" };
			case "missing":
				return { text: "找不到该目录", tone: "warn", note: "目录不存在时暂时跳过，创建后会自动识别。" };
			case "single":
				return { text: "单个 Skill · 含 SKILL.md", tone: "single", note: "这个目录本身就是一个 Skill，不再扫描它的子文件夹。" };
			case "set": {
				const n = info.skills.length;
				if (n === 0)
					return {
						text: "技能集合 · 找到 0 个 Skill",
						tone: "warn",
						note: this.settings.requireSkillMd ? "没有找到包含 SKILL.md 的直接子文件夹。" : "没有找到可用的子文件夹。",
					};
				return { text: `技能集合 · 找到 ${n} 个 Skill`, tone: "", note: "它的每个直接子文件夹各算一个 Skill。" };
			}
		}
	}

	private routingHint(routing: Routing): string {
		return routing.mode === "all"
			? "以后新增的 Agent 目录也会自动收到这些 Skill"
			: "以后新增的 Agent 目录不会收到这些 Skill";
	}

	private displayTargets(containerEl: HTMLElement) {
		const heading = new Setting(containerEl)
			.setName("Agent 目录（分发路径）")
			.setDesc(
				"链接会建在这些目录里 —— 也就是各个 Agent 读取技能的位置。若类型是 Claude 配置目录，请填它的配置目录（如 ~/.claude），链接会自动建到它下面的 skills 子目录。路径可以用 ~ 开头，也支持环境变量。",
			)
			.setHeading();
		heading.addButton((button) =>
			button.setButtonText("添加目录").onClick(() =>
				new TargetModal(this.app, null, async (added) => {
					this.addTarget(added.path, added.kind, added.label);
					await this.save(true);
				}).open(),
			),
		);

		const { fs, env } = this.ctx;
		const seen: { target: Target; key: string }[] = [];
		for (const target of this.settings.targets) {
			const resolved = resolveTarget(target, env);
			const notes: string[] = [];
			let canCreate = false;
			if (resolved.error !== undefined) notes.push(`已跳过：${resolved.error}。`);
			else {
				// Folders reached through a symlink count as the same folder and share one set of links.
				const key = folderKey(fs, resolved.path);
				const same = seen.find((s) => s.key === key);
				if (same) notes.push(`与「${same.target.label}」是同一目录。`);
				seen.push({ target, key });
				if (!fs.isDir(resolved.path)) {
					const config = target.kind === "claude" ? resolvePath(target.path, env).path : undefined;
					canCreate = !!config && fs.isDir(config);
					notes.push(canCreate ? "还没有 skills 子目录。" : "目录不存在，已跳过。");
				}
			}
			const where = tildify(resolved.path ?? target.path, env.home);
			const setting = new Setting(containerEl)
				.setName(target.label)
				.setDesc([`${KIND_NAMES[target.kind]}：${where}`, ...notes].join(" · "));
			this.addOpenButton(setting, () => target.path, "打开这个目录");
			if (canCreate)
				setting.addButton((button) =>
					button.setButtonText("创建 skills 子目录").onClick(() => {
						if (this.plugin.createSkillsFolder(target)) this.display();
					}),
				);
			setting
				.addExtraButton((button) =>
					button
						.setIcon("pencil")
						.setTooltip("编辑")
						.onClick(() =>
							new TargetModal(this.app, target, async (edited) => {
								Object.assign(target, edited);
								await this.save(true);
							}).open(),
						),
				)
				.addToggle((toggle) =>
					toggle.setValue(target.enabled).onChange(async (value) => {
						target.enabled = value;
						await this.save();
					}),
				)
				.addExtraButton((button) =>
					button
						.setIcon("trash")
						.setTooltip("移除并删除它创建的链接")
						.onClick(async () => {
							this.plugin.removeTarget(target);
							this.removeTarget(target);
							await this.save(true);
						}),
				);
		}
	}

	private removeTarget(target: Target) {
		this.settings.targets.remove(target);
		this.settings.sources.forEach((s) => (s.routing = forgetTarget(s.routing, target.id)));
		for (const [key, routing] of Object.entries(this.settings.skillRouting))
			this.settings.skillRouting[key] = forgetTarget(routing, target.id);
	}

	private addTarget(path: string, kind: TargetKind, label?: string) {
		const target = targetFor(path, kind, this.settings.targets.map((t) => t.id));
		if (label?.trim()) target.label = label.trim();
		this.settings.targets.push(target);
	}

	// Folders found on this computer that are not in the list. Nothing is added until the user asks.
	private displaySuggestions(containerEl: HTMLElement) {
		const { env } = this.ctx;
		// A found folder is stored as a literal path, so a "$" in its name is not read as a variable.
		const suggestions: (Pick<Target, "label" | "path" | "kind"> & { where: string })[] = unlinkedClaudeConfigs(
			this.ctx,
			this.settings.targets,
		).map((dir) => ({ label: claudeLabel(dir), path: literalPath(tildify(dir, env.home)), where: tildify(dir, env.home), kind: "claude" }));
		for (const folder of unlistedAgentFolders(this.ctx, this.settings.targets))
			suggestions.push({ label: folder.label, path: folder.path, where: folder.path, kind: "folder" });
		const hidden = this.settings.hiddenSuggestions;
		const shown = suggestions.filter((s) => !hidden.includes(s.path));
		if (!shown.length && !hidden.length) return;

		const heading = new Setting(containerEl)
			.setName("电脑上发现的目录")
			.setDesc("这些目录在本机被发现，但还没加入上方列表。不会自动添加；点击「添加」后才会生效。")
			.setHeading();
		if (hidden.length)
			heading.addExtraButton((button) =>
				button
					.setIcon("eye")
					.setTooltip(`显示已忽略的 ${hidden.length} 个`)
					.onClick(async () => {
						this.settings.hiddenSuggestions = [];
						await this.save(true);
					}),
			);
		for (const suggestion of shown) {
			const setting = new Setting(containerEl)
				.setName(suggestion.label)
				.setDesc(`${KIND_NAMES[suggestion.kind]}：${suggestion.where}`);
			this.addOpenButton(setting, () => suggestion.path, "打开这个目录");
			setting.addButton((button) =>
				button.setButtonText("添加").onClick(async () => {
					this.addTarget(suggestion.path, suggestion.kind, suggestion.label);
					await this.save(true);
				}),
			);
			setting.addExtraButton((button) =>
				button
					.setIcon("x")
					.setTooltip("忽略")
					.onClick(async () => {
						hidden.push(suggestion.path);
						await this.save(true);
					}),
			);
		}
	}

	private displaySkills(containerEl: HTMLElement) {
		const cfg = this.plugin.config();
		const skills = cfg ? listSkills(cfg, this.ctx) : [];
		const overrides = this.settings.skillRouting;
		const missing = Object.keys(overrides).filter((key) => !skills.some((s) => s.key === key));
		const held = heldSkills(this.settings, skills);
		if (!skills.length && !missing.length) return;
		const { home } = this.ctx.env;

		new Setting(containerEl)
			.setName("Skill 列表")
			.setDesc(
				"每个 Skill 默认跟随它所在技能目录的分发规则。改成「单独设置」可以为这一个 Skill 单独勾选 Agent 目录。为了彻底挡住某个目录，请停用该目录，或把来源设为「仅选中的 Agent 目录」：单独设置会跟随 Obsidian 内的改名，但不会跟随库外的改名。",
			)
			.setHeading();

		for (const skill of skills) {
			const custom = overrides[skill.key];
			const setting = new Setting(containerEl).setName(skill.name).setDesc(tildify(skill.dir, home));
			this.addOpenButton(setting, () => skill.dir, "打开这个 Skill 的文件夹");
			this.addHighlightButton(setting, "file-text", "在 Obsidian 中打开 SKILL.md", () =>
				this.plugin.openSkillMarkdown(skill.dir),
			);
			setting.addDropdown((dropdown) =>
				dropdown
					.addOptions({ group: "跟随所在目录", custom: "单独设置" })
					.setValue(custom ? "custom" : "group")
					.onChange(async (value) => {
						if (value === "custom") {
							// Start from where the skill goes now; later targets are not added to it.
							const now = effectiveRouting(this.settings, skill);
							overrides[skill.key] = { mode: "only", only: this.targetIds().filter((id) => routes(now, id)) };
						} else delete overrides[skill.key];
						await this.save(true);
					}),
			);
			if (custom) this.targetCheckboxes(setting.descEl, custom, (routing) => (overrides[skill.key] = routing));
		}

		for (const key of missing) {
			const waiting = skills.filter((s) => held.get(s.key) === key);
			const shown = showKey(key, home);
			const setting = new Setting(containerEl).setName(shown).setDesc(
				[
					"这个路径的单独设置对应的 Skill 目前没找到；如果它回来会继续生效。",
					...(waiting.length ? [`旁边的新 Skill 暂不分发，直到你选择：${waiting.map((s) => s.name).join("、")}。`] : []),
				].join(" "),
			);
			// A skill renamed outside Obsidian shows up as a new skill: hand it the choice.
			for (const skill of waiting)
				setting.addButton((button) =>
					button.setButtonText(`用于 ${skill.name}`).onClick(async () => {
						overrides[skill.key] = overrides[key];
						delete overrides[key];
						await this.save(true);
					}),
				);
			setting.addExtraButton((button) =>
				button
					.setIcon("trash")
					.setTooltip("忽略")
					.onClick(async () => {
						delete overrides[key];
						await this.save(true);
					}),
			);
		}
	}

	private targetIds(): string[] {
		return this.settings.targets.map((t) => t.id);
	}

	private targetCheckboxes(el: HTMLElement, routing: Routing, update: (routing: Routing) => void) {
		const list = el.createDiv({ cls: "skill-hub-targets" });
		let current = routing;
		for (const target of this.settings.targets) {
			const label = list.createEl("label", { cls: target.enabled ? undefined : "skill-hub-off" });
			const checkbox = label.createEl("input", { type: "checkbox" });
			checkbox.checked = routes(current, target.id);
			checkbox.onchange = async () => {
				current = setRoute(current, target.id, checkbox.checked);
				update(current);
				await this.save();
			};
			label.appendText(target.enabled ? target.label : `${target.label}（已关闭）`);
		}
	}
}

/** Adds a target, or edits one; the id never changes so routing keeps working. */
class TargetModal extends Modal {
	private kind: TargetKind;
	private path: string;
	private label: string;
	private target: Target | null;
	private onSave: (target: Pick<Target, "kind" | "path" | "label">) => Promise<void>;

	constructor(app: App, target: Target | null, onSave: (target: Pick<Target, "kind" | "path" | "label">) => Promise<void>) {
		super(app);
		this.target = target;
		this.onSave = onSave;
		this.kind = target?.kind ?? "claude";
		this.path = target?.path ?? "";
		this.label = target?.label ?? "";
	}

	onOpen() {
		this.titleEl.setText(this.target ? "编辑 Agent 目录" : "添加 Agent 目录");
		this.render();
	}

	private render() {
		const { contentEl } = this;
		contentEl.empty();
		new Setting(contentEl)
			.setName("类型")
			.setDesc(
				this.kind === "claude"
					? "Claude Code 保存配置的目录，例如 ~/.claude 或通过 CLAUDE_CONFIG_DIR 指定的目录。链接会建到它下面的 skills 子目录。"
					: "Agent 直接读取技能的目录，例如 ~/.agents/skills。",
			)
			.addDropdown((dropdown) =>
				dropdown
					.addOptions(KIND_NAMES)
					.setValue(this.kind)
					.onChange((value) => {
						this.kind = value as TargetKind;
						this.render();
					}),
			);
		new Setting(contentEl)
			.setName("目录路径")
			.setDesc("可以用 ~ 开头，也支持 Obsidian 能读到的环境变量；$ 本身是目录名的一部分时写成 $$。")
			.addText((text) =>
				text
					.setPlaceholder(this.kind === "claude" ? "~/.claude-work" : "~/.my-agent/skills")
					.setValue(this.path)
					.onChange((value) => (this.path = value)),
			);
		new Setting(contentEl)
			.setName("名称")
			.setDesc("显示在设置界面和上方的复选框里。")
			.addText((text) =>
				text
					.setPlaceholder(this.kind === "claude" ? claudeLabel(this.path || "~/.claude") : this.path || "我的 Agent")
					.setValue(this.label)
					.onChange((value) => (this.label = value)),
			);
		new Setting(contentEl)
			.addButton((button) => button.setButtonText("取消").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText(this.target ? "保存" : "添加")
					.setCta()
					.onClick(async () => {
						const typed = this.path.trim();
						if (!typed) return;
						// Normalise the path and default name the same way as targets added from suggestions.
						const shaped = targetFor(typed, this.kind, []);
						const label = this.label.trim();
						this.close();
						await this.onSave({ kind: shaped.kind, path: shaped.path, label: label || shaped.label });
					}),
			);
	}

	onClose() {
		this.contentEl.empty();
	}
}