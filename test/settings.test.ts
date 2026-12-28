// Drives the settings tab of the bundled plugin with a minimal stand-in for Obsidian's Setting API.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import type { Settings } from "../src/data.ts";
import type { Target } from "../src/model.ts";
import { toPosix } from "../src/paths.ts";
import type { Context, Op } from "../src/sync.ts";

const require = createRequire(import.meta.url);
const bundle = buildSync({
	entryPoints: ["src/main.ts"], bundle: true, platform: "node", format: "cjs",
	external: ["obsidian", "electron"], write: false,
}).outputFiles[0].text;
// Obsidian adds Array.prototype.remove; the bundle runs in its own realm.
const prelude =
	"Array.prototype.remove = function (x) { const i = this.indexOf(x); if (i >= 0) this.splice(i, 1); };\n" +
	"Array.prototype.add = function (x) { if (!this.includes(x)) this.push(x); };\n";

interface El {
	tag: string;
	cls: string;
	className: string;
	text: string;
	checked: boolean;
	children: El[];
	onchange: null | (() => unknown);
	rows?: Row[];
	empty(): void;
	createDiv(options?: { cls?: string; text?: string }): El;
	createEl(tag: string, options?: { cls?: string; text?: string; type?: string }): El;
	createSpan(options?: { cls?: string; text?: string }): El;
	appendText(text: string): void;
	setText(text: string): void;
	addClass(cls: string): void;
}

const el = (onEmpty?: () => void): El => {
	const add = (tag: string, options?: { cls?: string; text?: string }) => {
		const child = el();
		child.tag = tag;
		child.cls = options?.cls ?? "";
		child.text = options?.text ?? "";
		child.rows = node.rows;
		node.children.push(child);
		return child;
	};
	const node: El = {
		tag: "div", cls: "", text: "", checked: false, children: [], onchange: null,
		get className() { return node.cls; },
		set className(value: string) { node.cls = value; },
		empty() { node.children.length = 0; onEmpty?.(); },
		createDiv: (options) => add("div", options),
		createEl: (tag, options) => add(tag, options),
		createSpan: (options) => add("span", options),
		appendText(text) { node.text += text; },
		setText(text) { node.text = text; },
		addClass(cls) { node.cls = `${node.cls} ${cls}`.trim(); },
	};
	return node;
};

const findAll = (root: El, pred: (e: El) => boolean, out: El[] = []): El[] => {
	if (pred(root)) out.push(root);
	for (const child of root.children) findAll(child, pred, out);
	return out;
};

interface Control {
	text?: string;
	icon?: string;
	value?: unknown;
	placeholder?: string;
	options?: Record<string, string>;
	change?: (value: unknown) => unknown;
	click?: () => unknown;
	inputEl: El;
	extraSettingsEl: El;
}

interface Row {
	name: string;
	desc: string;
	heading: boolean;
	controls: Control[];
	descEl: El;
}

// What the plugin saves: the settings with targets under their own key.
type Stored = Omit<Settings, "targets"> & { agentFolders: Target[] };

async function openSettings(vault: string, home: string, data: object) {
	let saved = JSON.parse(JSON.stringify(data)) as Stored;
	const rows: Row[] = [];
	interface Tab { containerEl: El; display(): void; hide(): void }
	let currentTab: Tab | undefined;
	const modals: { title: string; row(name: string): Row; rows(): Row[]; button(label: string): () => Promise<void> }[] = [];
	const notices: string[] = [];
	const opened: string[] = [];
	let openError = "";
	const fileLookups: string[] = [];
	const openedInObsidian: string[] = [];
	let fileLookupEnabled = true;
	let settingsClosed = 0;

	const control = (row: Row) => {
		const c: Control & Record<string, unknown> = {
			inputEl: el(),
			extraSettingsEl: el(),
			setValue(v: unknown) { c.value = v; return c; },
			onChange(f: (value: unknown) => unknown) { c.change = f; return c; },
			onClick(f: () => unknown) { c.click = f; return c; },
			setButtonText(t: string) { c.text = t; return c; },
			setIcon(i: string) { c.icon = i; return c; },
			setTooltip(t?: string) { c.tooltip = t; return c; },
			setCta() { return c; },
			setPlaceholder(p: string) { c.placeholder = p; return c; },
			addOptions(opts: Record<string, string>) { c.options = { ...c.options, ...opts }; return c; },
			addClass(cls: string) { c.cls = cls; return c; },
		};
		row.controls.push(c);
		return c;
	};
	class Setting {
		row: Row;
		settingEl = el();
		descEl = el();
		constructor(parent?: El) {
			this.row = { name: "", desc: "", heading: false, controls: [], descEl: this.descEl };
			(parent?.rows ?? rows).push(this.row);
		}
		setName(name: string) { this.row.name = name; return this; }
		setDesc(desc: string) { this.row.desc = desc; return this; }
		setHeading() { this.row.heading = true; return this; }
		addToggle(cb: (c: unknown) => void) { cb(control(this.row)); return this; }
		addButton(cb: (c: unknown) => void) { cb(control(this.row)); return this; }
		addExtraButton(cb: (c: unknown) => void) { cb(control(this.row)); return this; }
		addSearch(cb: (c: unknown) => void) { cb(control(this.row)); return this; }
		addText(cb: (c: unknown) => void) { cb(control(this.row)); return this; }
		addDropdown(cb: (c: unknown) => void) { cb(control(this.row)); return this; }
	}
	class Adapter {
		getBasePath() { return vault; }
	}
	class HostPlugin {
		app = {
			vault: {
				adapter: new Adapter(), configDir: ".obsidian", on: () => undefined,
				getFileByPath: (filePath: string) => {
					fileLookups.push(filePath);
					return fileLookupEnabled ? { path: filePath, extension: "md" } : null;
				},
			},
			workspace: {
				onLayoutReady: (fn: () => void) => fn(),
				getLeaf: () => ({
					openFile: async (file: { path: string }) => {
						openedInObsidian.push(file.path);
					},
				}),
			},
			setting: { close: () => { settingsClosed++; } },
		};
		loadData() { return Promise.resolve(saved); }
		saveData(value: Stored) { saved = JSON.parse(JSON.stringify(value)) as Stored; return Promise.resolve(); }
		addSettingTab(value: Tab) { currentTab = value; }
		addCommand() {}
		registerEvent() {}
	}
	class PluginSettingTab {
		containerEl = el(() => { rows.length = 0; });
		constructor() { this.containerEl.rows = rows; }
	}
	class Modal {
		titleEl = el();
		contentEl: El;
		rows: Row[] = [];
		constructor() {
			this.contentEl = el(() => { this.rows.length = 0; });
			this.contentEl.rows = this.rows;
		}
		open() {
			(this as unknown as { onOpen(): void }).onOpen();
			const list = this.rows;
			modals.push({
				title: this.titleEl.text,
				rows: () => list,
				row(name: string) {
					const found = list.find((r) => r.name === name);
					assert.ok(found, `no modal setting named ${name}; have ${list.map((r) => r.name).join(", ")}`);
					return found;
				},
				button(label: string) {
					const found = list.flatMap((r) => r.controls).find((c) => c.text === label);
					assert.ok(found?.click, `no modal button ${label}`);
					return found.click as () => Promise<void>;
				},
			});
		}
		close() { (this as unknown as { onClose?(): void }).onClose?.(); }
	}
	const electronHost = {
		shell: {
			openPath: async (target: string) => {
				opened.push(target);
				return openError;
			},
		},
	};
	const host = {
		Plugin: HostPlugin, FileSystemAdapter: Adapter, TFolder: class {}, Setting, PluginSettingTab,
		Notice: class { constructor(message: string) { notices.push(message); } },
		Modal, AbstractInputSuggest: class {},
		debounce: (fn: () => void) => fn, normalizePath: (p: string) => p,
	};
	const module = { exports: {} as { default: new () => { onload(): Promise<void>; ctx: Context; plan(): Op[] } } };
	runInNewContext(prelude + bundle, {
		module, exports: module.exports, structuredClone, process,
		require: (name: string) => name === "obsidian" ? host : name === "electron" ? electronHost : require(name) as unknown,
	});
	const plugin = new module.exports.default();
	await plugin.onload();
	// Never look at the real home folder or environment.
	plugin.ctx = { fs: plugin.ctx.fs, env: { home, vars: {} } };
	currentTab!.display();

	const row = (name: string) => {
		const found = rows.find((r) => r.name === name);
		assert.ok(found, `no setting named ${name}; have ${rows.map((r) => r.name).join(", ")}`);
		return found;
	};
	const button = (name: string, label: string) => {
		const found = row(name).controls.find((c) => c.text === label || c.icon === label);
		assert.ok(found?.click, `no ${label} on ${name}`);
		return found.click;
	};
	const sourceHeads = () => rows.filter((r) => r.controls.some((c) => c.placeholder?.includes("my-skills")));
	const redisplay = () => currentTab!.display();
	const badges = () => findAll(currentTab!.containerEl, (e) => e.cls.split(/\s+/).includes("skill-hub-badge")).map((e) => e.text);
	return {
		plugin, data: () => saved, rows: () => rows, row, button, sourceHeads, redisplay, badges,
		container: () => currentTab!.containerEl,
		lastModal: () => modals.at(-1)!,
		opened: () => opened,
		notices: () => notices,
		setOpenError: (value: string) => { openError = value; },
		fileLookups: () => fileLookups,
		openedInObsidian: () => openedInObsidian,
		setFileLookupEnabled: (value: boolean) => { fileLookupEnabled = value; },
		settingsClosed: () => settingsClosed,
	};
}

/** Fills the path of one skill-folder card; its badge refreshes in place without redrawing the page. */
const setSourcePath = async (ui: Awaited<ReturnType<typeof openSettings>>, index: number, value: string) => {
	const head = ui.sourceHeads()[index];
	assert.ok(head, `no skill folder card #${index}`);
	await head.controls[0].change!(value);
};

test("settings add skill folders, route a skill, add a suggested Claude profile, and override one skill", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	const source = path.join(tmp, "projects/skills");
	const single = path.join(tmp, "projects/solo-skill");
	fs.mkdirSync(path.join(source, "example"), { recursive: true });
	fs.writeFileSync(path.join(source, "example/SKILL.md"), "");
	fs.mkdirSync(path.join(source, "draft"), { recursive: true });
	fs.mkdirSync(single, { recursive: true });
	fs.writeFileSync(path.join(single, "SKILL.md"), "");
	fs.mkdirSync(path.join(home, ".claude/projects"), { recursive: true });
	fs.mkdirSync(path.join(home, ".claude/skills"));
	for (const profile of [".claude-work", ".claude-old"]) {
		fs.mkdirSync(path.join(home, profile));
		fs.writeFileSync(path.join(home, profile, ".claude.json"), "{}");
	}
	// Sync stays off, so nothing is linked while the settings are edited.
	const ui = await openSettings(vault, home, {
		version: 3, enabled: false, requireSkillMd: true, sources: [],
		agentFolders: [{ id: "claude", label: "Claude Code", kind: "claude", path: "~/.claude", enabled: true }],
		skillRouting: {}, hiddenSuggestions: [], managedLinks: {},
	});
	const tilde = (...parts: string[]) => path.join("~", ...parts);

	assert.equal(ui.row("技能目录").heading, true);
	assert.equal(ui.sourceHeads().length, 0);
	await ui.button("技能目录", "添加目录")();
	assert.equal(ui.sourceHeads().length, 1);
	assert.deepEqual(ui.badges(), ["请输入目录路径"]);

	await setSourcePath(ui, 0, source);
	assert.deepEqual(ui.badges(), ["技能集合 · 找到 1 个 Skill"]);
	assert.match(ui.row("分发到").desc, /以后新增的 Agent 目录也会自动收到这些 Skill/);

	await ui.button("技能目录", "添加目录")();
	await setSourcePath(ui, 1, single);
	assert.deepEqual(ui.badges(), ["技能集合 · 找到 1 个 Skill", "单个 Skill · 含 SKILL.md"]);
	assert.match(ui.data().sources[1].path, /solo-skill/);

	assert.match(ui.row("Claude Code").desc, new RegExp(`^Claude 配置目录：${tilde(".claude", "skills").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
	assert.ok(ui.row("电脑上发现的目录").heading);
	await ui.button("Claude Code（work）", "添加")();
	assert.deepEqual(ui.data().agentFolders.at(-1), {
		id: "claude-work", label: "Claude Code（work）", kind: "claude", path: path.join("~", ".claude-work"), enabled: true,
	});
	assert.match(ui.row("Claude Code（work）").desc, /还没有 skills 子目录/);
	ui.button("Claude Code（work）", "创建 skills 子目录")();
	assert.ok(fs.statSync(path.join(home, ".claude-work/skills")).isDirectory());

	await ui.button("Claude Code（old）", "x")();
	assert.deepEqual(ui.data().hiddenSuggestions, [path.join("~", ".claude-old")]);
	assert.equal(ui.rows().some((r) => r.name === "Claude Code（old）"), false);

	// The skill list shows both skills; only example has SKILL.md in the set folder.
	assert.equal(ui.rows().some((r) => r.name === "draft"), false);
	assert.deepEqual(ui.row("example").controls.slice(0, 2).map((c) => c.icon), ["folder-open", "file-text"]);
	const dropdown = ui.row("example").controls[2];
	assert.equal(dropdown.value, "group");
	assert.equal(ui.row("example").desc, tildifyPath(path.join(source, "example"), home));
	await dropdown.change!("custom");
	const key = toPosix(path.join(source, "example"));
	assert.deepEqual(ui.data().skillRouting[key], { mode: "only", only: ["claude", "claude-work"] });
	const [claude, work] = ui.row("example").descEl.children[0].children;
	assert.equal(claude.text, "Claude Code");
	assert.equal(work.text, "Claude Code（work）");
	claude.children[0].checked = false;
	await claude.children[0].onchange!();
	assert.deepEqual(ui.data().skillRouting[key], { mode: "only", only: ["claude-work"] });
	// The plan comes from the bundle's realm; compare plain copies. solo-skill follows its source (all targets).
	const workExample = path.join(home, ".claude-work/skills/example");
	const claudeSolo = path.join(home, ".claude/skills/solo-skill");
	const workSolo = path.join(home, ".claude-work/skills/solo-skill");
	const planned = JSON.parse(JSON.stringify(ui.plugin.plan().map((op) => [op.kind, op.link]))) as [string, string][];
	assert.deepEqual(planned.sort(), [["create", claudeSolo], ["create", workExample], ["create", workSolo]].sort());

	// Removing the target also strips it from every route.
	await ui.button("Claude Code（work）", "trash")();
	assert.deepEqual(ui.data().agentFolders.map((t) => t.id), ["claude"]);
	assert.deepEqual(ui.data().skillRouting[key], { mode: "only", only: [] });
	assert.ok(ui.rows().some((r) => r.name === "Claude Code（work）" && r.controls.some((c) => c.text === "添加")));
});

/** Mirrors the plugin's display form for a path under the home folder. */
function tildifyPath(p: string, home: string): string {
	const rel = path.relative(home, p);
	return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join("~", rel) : p;
}

test("the add-target dialog creates a folder target and the edit dialog renames it", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	fs.mkdirSync(home, { recursive: true });
	const ui = await openSettings(vault, home, {
		version: 3, enabled: false, requireSkillMd: true, sources: [],
		agentFolders: [], skillRouting: {}, hiddenSuggestions: [], managedLinks: {},
	});
	await ui.button("Agent 目录（分发路径）", "添加目录")();
	let modal = ui.lastModal();
	assert.equal(modal.title, "添加 Agent 目录");
	assert.equal(modal.row("类型").controls[0].value, "claude");
	await modal.row("类型").controls[0].change!("folder");
	modal = ui.lastModal();
	assert.match(modal.row("类型").desc, /Agent 直接读取技能的目录/);
	await modal.row("目录路径").controls[0].change!("~/.my-agent/skills");
	await modal.row("名称").controls[0].change!("我的 Agent");
	await modal.button("添加")();
	assert.deepEqual(ui.data().agentFolders, [
		{ id: "my-agent", label: "我的 Agent", kind: "folder", path: "~/.my-agent/skills", enabled: true },
	]);

	ui.button("我的 Agent", "pencil")();
	modal = ui.lastModal();
	assert.equal(modal.title, "编辑 Agent 目录");
	assert.equal(modal.row("目录路径").controls[0].value, "~/.my-agent/skills");
	await modal.row("名称").controls[0].change!("另一个名字");
	await modal.button("保存")();
	assert.deepEqual(ui.data().agentFolders.map((t) => [t.id, t.label]), [["my-agent", "另一个名字"]]);
});

test("settings suggest Antigravity's skills folder once it exists", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	fs.mkdirSync(path.join(home, ".agents/skills"), { recursive: true });
	const data = {
		version: 3, enabled: false, requireSkillMd: true, sources: [],
		agentFolders: [{ id: "agents", label: "共享 Agent 目录", kind: "folder", path: "~/.agents/skills", enabled: true }],
		skillRouting: {}, hiddenSuggestions: [], managedLinks: {},
	};
	assert.equal((await openSettings(vault, home, data)).rows().some((r) => r.name === "Antigravity"), false);

	fs.mkdirSync(path.join(home, ".gemini/config/skills"), { recursive: true });
	const ui = await openSettings(vault, home, data);
	assert.equal(ui.row("Antigravity").desc, "技能目录：~/.gemini/config/skills");
	await ui.button("Antigravity", "添加")();
	assert.deepEqual(ui.data().agentFolders.at(-1), {
		id: "antigravity", label: "Antigravity", kind: "folder", path: "~/.gemini/config/skills", enabled: true,
	});
	assert.equal(ui.rows().some((r) => r.name === "Antigravity" && r.controls.some((c) => c.text === "添加")), false);
});

test("settings show folders reached through a symlink as one, and hand a lost custom choice to a renamed skill", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	const source = path.join(tmp, "projects/skills");
	fs.mkdirSync(path.join(source, "diary"), { recursive: true });
	fs.writeFileSync(path.join(source, "diary/SKILL.md"), "");
	fs.mkdirSync(path.join(home, ".agents/skills"), { recursive: true });
	fs.mkdirSync(path.join(home, ".claude/projects"), { recursive: true });
	fs.symlinkSync(path.join(home, ".agents/skills"), path.join(home, ".claude/skills"), "junction");
	const oldKey = toPosix(path.join(source, "journal"));
	const ui = await openSettings(vault, home, {
		version: 3, enabled: false, requireSkillMd: true,
		sources: [{ path: source, routing: { mode: "all", except: [] } }],
		agentFolders: [
			{ id: "agents", label: "共享 Agent 目录", kind: "folder", path: "~/.agents/skills", enabled: true },
			{ id: "claude", label: "Claude Code", kind: "claude", path: "~/.claude", enabled: true },
		],
		// The skill was renamed from journal to diary outside Obsidian.
		skillRouting: { [oldKey]: { mode: "only", only: ["claude"] } },
		hiddenSuggestions: [], managedLinks: {},
	});
	assert.match(ui.row("Claude Code").desc, /与「共享 Agent 目录」是同一目录/);
	const missingName = showKeyForTest(oldKey, home);
	assert.match(ui.row(missingName).desc, /旁边的新 Skill 暂不分发，直到你选择：diary/);
	await ui.button(missingName, "用于 diary")();
	assert.deepEqual(ui.data().skillRouting, { [toPosix(path.join(source, "diary"))]: { mode: "only", only: ["claude"] } });
	assert.equal(ui.rows().some((r) => r.name === missingName), false);
});

function showKeyForTest(key: string, home: string): string {
	return tildifyPath(key.split("/").join(path.sep), home);
}

test("source cards report missing folders, unresolved variables and find no skills, and can be removed", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	fs.mkdirSync(home, { recursive: true });
	const missing = path.join(tmp, "no-such-folder");
	const emptySet = path.join(tmp, "empty-set");
	fs.mkdirSync(emptySet, { recursive: true });
	const ui = await openSettings(vault, home, {
		version: 3, enabled: false, requireSkillMd: true,
		sources: [
			{ path: missing, routing: { mode: "all", except: [] } },
			{ path: emptySet, routing: { mode: "all", except: [] } },
		],
		agentFolders: [], skillRouting: {}, hiddenSuggestions: [], managedLinks: {},
	});
	assert.deepEqual(ui.badges(), ["找不到该目录", "技能集合 · 找到 0 个 Skill"]);
	await setSourcePath(ui, 1, "$NOPE_VAR/skills");
	assert.deepEqual(ui.badges()[1], "无法读取：环境变量 $NOPE_VAR 未在 Obsidian 的环境中设置");

	// Deleting a card removes it from settings; closing settings saves and syncs nothing while off.
	const firstHead = ui.sourceHeads()[0];
	await firstHead.controls.find((c) => c.icon === "trash")!.click!();
	assert.deepEqual(ui.data().sources.map((s) => s.path), ["$NOPE_VAR/skills"]);
	assert.equal(ui.sourceHeads().length, 1);
});

test("open-folder buttons open each configured folder itself and explain when they cannot", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	const tilde = (...parts: string[]) => path.join("~", ...parts);
	const sourceDir = path.join(home, "my-skills");
	fs.mkdirSync(path.join(sourceDir, "example"), { recursive: true });
	fs.writeFileSync(path.join(sourceDir, "example/SKILL.md"), "");
	fs.mkdirSync(path.join(home, ".claude/projects"), { recursive: true });
	fs.mkdirSync(path.join(home, ".claude-work"), { recursive: true });
	fs.writeFileSync(path.join(home, ".claude-work/.claude.json"), "{}");

	const ui = await openSettings(vault, home, {
		version: 3, enabled: false, requireSkillMd: true,
		sources: [
			{ path: tilde("my-skills"), routing: { mode: "all", except: [] } },
		],
		agentFolders: [
			{ id: "claude", label: "Claude Code", kind: "claude", path: tilde(".claude"), enabled: true },
			{ id: "missing", label: "缺失目录", kind: "folder", path: tilde("missing"), enabled: true },
		],
		skillRouting: {}, hiddenSuggestions: [], managedLinks: {},
	});
	const sourceOpen = (index: number) => {
		const button = ui.sourceHeads()[index].controls.find((c) => c.icon === "folder-open");
		assert.ok(button?.click, `no open button on source #${index}`);
		return button.click;
	};

	// Source: ~ is expanded and the source folder itself is opened.
	await sourceOpen(0)();
	assert.equal(ui.opened().at(-1), sourceDir);

	// Claude target: open the configured config folder, never its skills subfolder.
	await ui.button("Claude Code", "folder-open")();
	assert.equal(ui.opened().at(-1), path.join(home, ".claude"));

	// Discovered folders keep the same open button and open the suggested path.
	await ui.button("Claude Code（work）", "folder-open")();
	assert.equal(ui.opened().at(-1), path.join(home, ".claude-work"));

	// Skill list: open that skill's own folder.
	await ui.button("example", "folder-open")();
	assert.equal(ui.opened().at(-1), path.join(sourceDir, "example"));

	// Missing folder: explain instead of opening or creating it.
	const openedBefore = ui.opened().length;
	await ui.button("缺失目录", "folder-open")();
	assert.equal(ui.opened().length, openedBefore);
	assert.match(ui.notices().at(-1)!, /目录不存在，未打开/);

	// Empty path: ask for a path.
	await ui.button("技能目录", "添加目录")();
	await sourceOpen(1)();
	assert.equal(ui.opened().length, openedBefore);
	assert.match(ui.notices().at(-1)!, /请先填写目录路径/);

	// Unresolved environment variable: explain which variable is missing.
	await setSourcePath(ui, 0, "$NOPE_VAR/skills");
	await sourceOpen(0)();
	assert.equal(ui.opened().length, openedBefore);
	assert.match(ui.notices().at(-1)!, /环境变量 \$NOPE_VAR 未在 Obsidian 的环境中设置/);

	// Shell failure: surface the system message.
	await setSourcePath(ui, 0, sourceDir);
	ui.setOpenError("拒绝访问");
	await sourceOpen(0)();
	assert.equal(ui.opened().length, openedBefore + 1);
	assert.match(ui.notices().at(-1)!, /拒绝访问/);
});

test("skill list document buttons open each skill's own SKILL.md in Obsidian, inside or outside the vault", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-settings-")));
	const vault = path.join(tmp, "vault");
	const home = path.join(tmp, "home");
	const tilde = (...parts: string[]) => path.join("~", ...parts);
	const externalSource = path.join(home, "my-skills");
	const localSource = path.join(vault, "local-skills");
	const externalMd = path.join(externalSource, "external-skill", "SKILL.md");
	const localMd = path.join(localSource, "local-skill", "SKILL.md");
	fs.mkdirSync(path.dirname(externalMd), { recursive: true });
	fs.writeFileSync(externalMd, "outside");
	fs.mkdirSync(path.dirname(localMd), { recursive: true });
	fs.writeFileSync(localMd, "inside");

	const ui = await openSettings(vault, home, {
		version: 3, enabled: false, requireSkillMd: true,
		sources: [
			{ path: tilde("my-skills"), routing: { mode: "all", except: [] } },
			{ path: localSource, routing: { mode: "all", except: [] } },
		],
		agentFolders: [], skillRouting: {}, hiddenSuggestions: [], managedLinks: {},
	});
	assert.deepEqual(ui.row("external-skill").controls.slice(0, 2).map((c) => c.icon), ["folder-open", "file-text"]);

	// File outside the vault: use Obsidian's "file:" external-file path.
	await ui.button("external-skill", "file-text")();
	const externalKey = `file:${externalMd}`;
	assert.equal(ui.fileLookups().at(-1), externalKey);
	assert.equal(ui.openedInObsidian().at(-1), externalKey);
	assert.equal(ui.settingsClosed(), 1);

	// File inside the vault: use the vault-relative path.
	await ui.button("local-skill", "file-text")();
	assert.equal(ui.fileLookups().at(-1), "local-skills/local-skill/SKILL.md");
	assert.equal(ui.openedInObsidian().at(-1), "local-skills/local-skill/SKILL.md");
	assert.equal(ui.settingsClosed(), 2);

	// Missing SKILL.md: explain and do not try to open or create anything.
	fs.unlinkSync(externalMd);
	const lookupsBefore = ui.fileLookups().length;
	const openedBefore = ui.openedInObsidian().length;
	await ui.button("external-skill", "file-text")();
	assert.equal(ui.fileLookups().length, lookupsBefore);
	assert.equal(ui.openedInObsidian().length, openedBefore);
	assert.match(ui.notices().at(-1)!, /找不到 SKILL\.md/);
	assert.equal(ui.settingsClosed(), 2);

	// Obsidian refuses the external file (for example, a version without external-file support).
	fs.writeFileSync(externalMd, "outside");
	ui.setFileLookupEnabled(false);
	await ui.button("external-skill", "file-text")();
	assert.equal(ui.openedInObsidian().length, openedBefore);
	assert.match(ui.notices().at(-1)!, /Obsidian 1\.14/);
	assert.equal(ui.settingsClosed(), 2);
});