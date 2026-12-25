import * as path from "path";
import { FileSystemAdapter, Notice, Plugin, TAbstractFile, TFolder, debounce } from "obsidian";
import { type Settings, defaultSettings, loadSettings, toData } from "./data.ts";
import { type Target, resolveTarget } from "./model.ts";
import { PreviewModal } from "./preview.ts";
import { affectsSources, followFolderRename } from "./rename.ts";
import { countSummary, noticeLines, previewSections } from "./report.ts";
import { SkillHubSettingTab } from "./settings.ts";
import { type Context, type Op, type SyncConfig, apply, collectManagedLinks, nodeContext, plan, planRemoval } from "./sync.ts";

export default class SkillHubPlugin extends Plugin {
	settings: Settings = defaultSettings();
	ctx: Context = nodeContext();
	private reportedConflicts = new Set<string>();
	requestSync = debounce(() => this.sync(), 500, true);

	async onload() {
		// Broken entries are repaired in memory; the current format is written with the first change or sync record.
		this.settings = loadSettings(await this.loadData()).settings;

		this.addSettingTab(new SkillHubSettingTab(this.app, this));
		this.addCommand({ id: "sync-now", name: "立即同步", callback: () => this.sync(true) });
		this.addCommand({ id: "preview", name: "预览变更", callback: () => this.preview() });
		this.addCommand({
			id: "remove-links",
			name: "移除本插件创建的所有链接",
			callback: () => this.removeLinks(),
		});

		const onChange = (file: TAbstractFile, oldPath?: string) => {
			const vaultPath = this.vaultPath();
			if (!vaultPath) return;
			if (oldPath && file instanceof TFolder && followFolderRename(this.settings, vaultPath, this.ctx.env, oldPath, file.path)) {
				void this.saveSettings();
				this.requestSync();
				return;
			}
			const changed = [file.path, ...(oldPath ? [oldPath] : [])].map((p) => path.resolve(vaultPath, p));
			if (changed.some((p) => affectsSources(this.settings, this.ctx.env, p))) this.requestSync();
		};
		this.app.workspace.onLayoutReady(() => {
			this.sync();
			this.registerEvent(this.app.vault.on("create", onChange));
			this.registerEvent(this.app.vault.on("delete", onChange));
			this.registerEvent(this.app.vault.on("rename", onChange));
		});
	}

	async saveSettings() {
		await this.saveData(toData(this.settings));
	}

	vaultPath(): string | null {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
	}

	config(): SyncConfig | null {
		if (!this.vaultPath()) return null;
		const { requireSkillMd, sources, targets, skillRouting, managedLinks } = this.settings;
		return { requireSkillMd, sources, targets, skillRouting, managedLinks };
	}

	plan(): Op[] {
		const cfg = this.config();
		return cfg ? plan(cfg, this.ctx) : [];
	}

	/** Shows what a sync would change. Confirming applies it, turning sync on first when it is off. */
	preview(onCancel?: () => void) {
		const cfg = this.config();
		if (!cfg) return;
		const ops = plan(cfg, this.ctx);
		const enabling = !this.settings.enabled;
		new PreviewModal(this.app, {
			title: enabling ? "开启同步" : "预览变更",
			summary: countSummary(ops),
			sections: previewSections(ops, this.settings.targets, this.ctx.env.home),
			confirmText: enabling ? "开启同步" : ops.some((op) => op.kind !== "conflict") ? "应用变更" : undefined,
			onConfirm: async () => {
				if (enabling) {
					this.settings.enabled = true;
					await this.saveSettings();
				}
				this.sync(true);
			},
			onCancel,
		}).open();
	}

	sync(verbose = false) {
		if (!this.settings.enabled) {
			if (verbose) new Notice("Skill Hub\n同步已关闭，请在插件设置中开启。");
			return;
		}
		this.run(this.plan(), verbose);
	}

	removeTarget(target: Target) {
		const cfg = this.config();
		if (cfg && this.settings.enabled) this.run(planRemoval(cfg, this.ctx, [target.id]), false);
	}

	/** Creates the skills folder inside an existing Claude Code config folder. */
	createSkillsFolder(target: Target): boolean {
		const resolved = resolveTarget(target, this.ctx.env);
		if (resolved.error !== undefined) return false;
		try {
			this.ctx.fs.mkdir(resolved.path);
			return true;
		} catch (e) {
			new Notice(`Skill Hub\n无法创建 ${resolved.path}：${e instanceof Error ? e.message : String(e)}`);
			return false;
		}
	}

	private removeLinks() {
		const cfg = this.config();
		if (!cfg) return;
		this.settings.enabled = false;
		void this.saveSettings();
		this.run(planRemoval(cfg, this.ctx), true);
	}

	private run(ops: Op[], verbose: boolean) {
		const { done, failed } = apply(ops, this.ctx.fs);
		const cfg = this.config();
		if (cfg) {
			const managed = collectManagedLinks(cfg, this.ctx);
			if (JSON.stringify(managed) !== JSON.stringify(this.settings.managedLinks)) {
				this.settings.managedLinks = managed;
				void this.saveSettings();
			}
		}
		const conflicts = ops.filter((op) => op.kind === "conflict");
		const fresh = verbose ? conflicts : conflicts.filter((op) => !this.reportedConflicts.has(op.link));
		fresh.forEach((op) => this.reportedConflicts.add(op.link));
		const lines = noticeLines(done, fresh, failed, this.settings.targets, this.ctx.env.home);
		// Problems stay on screen longer than a plain summary.
		if (lines.length || verbose)
			new Notice(`Skill Hub\n${lines.join("\n") || "所有链接都已是最新状态。"}`, fresh.length || failed.length ? 15000 : undefined);
	}
}