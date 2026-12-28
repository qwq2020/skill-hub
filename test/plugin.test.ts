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

// What the plugin saves: the settings with targets under their own key.
type Stored = Omit<Settings, "targets"> & { agentFolders: Target[] };

const require = createRequire(import.meta.url);
const bundle = buildSync({
	entryPoints: ["src/main.ts"], bundle: true, platform: "node", format: "cjs",
	external: ["obsidian", "electron"], write: false,
}).outputFiles[0].text;

class Folder {
	path: string;
	constructor(value: string) { this.path = value; }
}

// Exercise the shipped plugin entry point with only Obsidian's host API stubbed.
async function loadPlugin(vaultPath: string, data: object) {
	let saved = JSON.parse(JSON.stringify(data)) as Stored;
	const events = new Map<string, (file: Folder, oldPath?: string) => void>();
	const commands = new Map<string, () => void>();
	class Adapter {
		getBasePath() { return vaultPath; }
	}
	class HostPlugin {
		app = {
			vault: {
				adapter: new Adapter(),
				configDir: ".obsidian",
				on: (name: string, fn: (file: Folder, oldPath?: string) => void) => events.set(name, fn),
			},
			workspace: { onLayoutReady: (fn: () => void) => fn() },
		};
		loadData() { return Promise.resolve(saved); }
		saveData(value: Stored) {
			saved = JSON.parse(JSON.stringify(value)) as Stored;
			return Promise.resolve();
		}
		addSettingTab() {}
		addCommand(command: { id: string; callback: () => void }) { commands.set(command.id, command.callback); }
		registerEvent() {}
	}
	const host = {
		Plugin: HostPlugin, FileSystemAdapter: Adapter, TFolder: Folder,
		Notice: class {}, PluginSettingTab: class {}, Modal: class {}, AbstractInputSuggest: class {},
		debounce: (fn: () => void) => fn,
	};
	const electronHost = { shell: { openPath: async () => "" } };
	const module = { exports: {} as { default: new () => { onload(): Promise<void>; settings: Settings; ctx: { fs: unknown; env: { home: string; vars: Record<string, string | undefined> } } } } };
	runInNewContext(bundle, {
		module, exports: module.exports, structuredClone, process,
		require: (name: string) => name === "obsidian" ? host : name === "electron" ? electronHost : require(name) as unknown,
	});
	const plugin = new module.exports.default();
	await plugin.onload();
	// A home folder outside the temp directory, so renamed source paths stay absolute and readable.
	plugin.ctx.env = { home: path.join(path.dirname(vaultPath), "home"), vars: {} };
	return {
		plugin,
		data: () => saved,
		command: (id: string) => commands.get(id)!(),
		rename: (oldRel: string, newRel: string) => {
			fs.renameSync(path.join(vaultPath, oldRel), path.join(vaultPath, newRel));
			events.get("rename")!(new Folder(newRel), oldRel);
		},
		create: (rel: string) => events.get("create")!(new Folder(rel)),
		remove: (rel: string) => events.get("delete")!(new Folder(rel)),
	};
}

function fixture(enabled = true) {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-plugin-")));
	const vault = path.join(tmp, "vault");
	const sourceDir = path.join(vault, "parent/skills");
	const target = path.join(tmp, "agent");
	fs.mkdirSync(path.join(sourceDir, "example"), { recursive: true });
	fs.writeFileSync(path.join(sourceDir, "example/SKILL.md"), "example");
	fs.mkdirSync(target);
	return {
		tmp, vault, sourceDir, target,
		data: {
			version: 3,
			enabled,
			requireSkillMd: true,
			sources: [{ path: sourceDir, routing: { mode: "all", except: [] } }],
			agentFolders: [{ id: "agent", label: "Agent", kind: "folder", path: target, enabled: true }],
			skillRouting: {},
			hiddenSuggestions: [],
			managedLinks: {},
		},
	};
}

test("plugin startup records existing links and repairs them after the source folder moves", async () => {
	const { tmp, sourceDir, target, data } = fixture();
	fs.symlinkSync(path.join(sourceDir, "example"), path.join(target, "example"), "junction");
	const first = await loadPlugin(path.dirname(sourceDir), data);
	assert.equal(first.data().managedLinks[path.join(target, "example")], path.join(sourceDir, "example"));
	const moved = path.join(tmp, "moved-skills");
	fs.renameSync(sourceDir, moved);
	const secondData = { ...first.data(), sources: [{ path: moved, routing: { mode: "all", except: [] } }] };
	const second = await loadPlugin(path.dirname(sourceDir), secondData);
	assert.equal(fs.readFileSync(path.join(target, "example/SKILL.md"), "utf8"), "example");
	assert.equal(second.data().managedLinks[path.join(target, "example")], path.join(moved, "example"));
});

test("a parent rename event persists the new source path and updates links", async () => {
	const { vault, target, data } = fixture();
	const host = await loadPlugin(vault, data);
	host.rename("parent", "renamed");
	assert.equal(host.data().sources[0].path, path.join(vault, "renamed/skills"));
	assert.equal(fs.realpathSync(path.join(target, "example")), path.join(vault, "renamed/skills/example"));
});

test("source settings follow renames while sync is off without creating links", async () => {
	const { vault, target, data } = fixture(false);
	const host = await loadPlugin(vault, data);
	host.rename("parent", "renamed");
	assert.equal(host.data().sources[0].path, path.join(vault, "renamed/skills"));
	assert.deepEqual(fs.readdirSync(target), []);
});

test("settings are saved in version 3 and round-trip unchanged", async () => {
	const { vault, data } = fixture(false);
	const host = await loadPlugin(vault, data);
	assert.deepEqual(host.data(), data);
	assert.equal(host.data().version, 3);
	const again = await loadPlugin(vault, host.data());
	assert.deepEqual(again.data(), data);
});

test("per-skill routing sends a skill to one Claude profile only and follows renames in the vault", async () => {
	const { tmp, vault, sourceDir } = fixture();
	for (const profile of ["profile-a", "profile-b"]) fs.mkdirSync(path.join(tmp, profile, "skills"), { recursive: true });
	const host = await loadPlugin(vault, {
		version: 3,
		enabled: true,
		requireSkillMd: true,
		sources: [{ path: sourceDir, routing: { mode: "all", except: [] } }],
		agentFolders: [
			{ id: "a", label: "A", kind: "claude", path: path.join(tmp, "profile-a"), enabled: true },
			{ id: "b", label: "B", kind: "claude", path: path.join(tmp, "profile-b"), enabled: true },
		],
		skillRouting: { [toPosix(path.join(sourceDir, "example"))]: { mode: "only", only: ["b"] } },
	});
	assert.deepEqual(fs.readdirSync(path.join(tmp, "profile-a/skills")), []);
	assert.equal(fs.realpathSync(path.join(tmp, "profile-b/skills/example")), path.join(sourceDir, "example"));
	host.rename("parent/skills/example", "parent/skills/renamed");
	assert.deepEqual(Object.keys(host.data().skillRouting), [toPosix(path.join(sourceDir, "renamed"))]);
	assert.deepEqual(fs.readdirSync(path.join(tmp, "profile-a/skills")), []);
	assert.equal(fs.realpathSync(path.join(tmp, "profile-b/skills/renamed")), path.join(sourceDir, "renamed"));
});

test("creating and deleting a skill folder inside a source triggers sync through vault events", async () => {
	const { tmp, sourceDir, target, data } = fixture();
	const host = await loadPlugin(path.join(tmp, "vault"), data);
	assert.equal(fs.realpathSync(path.join(target, "example")), path.join(sourceDir, "example"));
	fs.mkdirSync(path.join(sourceDir, "fresh"));
	fs.writeFileSync(path.join(sourceDir, "fresh/SKILL.md"), "fresh");
	host.create("parent/skills/fresh");
	assert.equal(fs.realpathSync(path.join(target, "fresh")), path.join(sourceDir, "fresh"));
	fs.rmSync(path.join(sourceDir, "fresh"), { recursive: true });
	host.remove("parent/skills/fresh");
	assert.equal(fs.existsSync(path.join(target, "fresh")), false);
});

const linksIn = (dir: string) => Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readlinkSync(path.join(dir, name))]));

test("removing all links clears them and turns sync off", async () => {
	const { tmp, sourceDir, target, data } = fixture();
	const host = await loadPlugin(path.join(tmp, "vault"), data);
	assert.deepEqual(Object.keys(linksIn(target)), ["example"]);
	host.command("remove-links");
	assert.deepEqual(fs.readdirSync(target), []);
	assert.equal(host.data().enabled, false);
	assert.ok(fs.existsSync(path.join(sourceDir, "example/SKILL.md")));
});