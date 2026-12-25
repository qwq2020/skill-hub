// Settings: defaults, the current format, validation, and dropping older formats.
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { SETTINGS_VERSION, defaultSettings, loadSettings, toData } from "../src/data.ts";
import { claudeLabel, resolveTarget, targetFor } from "../src/model.ts";
import { fakeEnv } from "./fakefs.ts";

const home = path.resolve("/fake/home");
const env = fakeEnv(home);

test("a fresh install starts with no skill folders and the two default agent folders", () => {
	const { settings, changed } = loadSettings(null);
	assert.equal(changed, false);
	assert.equal(settings.version, 3);
	assert.equal(settings.enabled, false);
	assert.equal(settings.requireSkillMd, true);
	assert.deepEqual(settings.sources, []);
	assert.deepEqual(
		settings.targets.map((t) => [t.id, t.label, t.kind, t.path, t.enabled]),
		[
			["agents", "共享 Agent 目录", "folder", "~/.agents/skills", true],
			["claude", "Claude Code", "claude", "~/.claude", true],
		],
	);
	assert.deepEqual(settings, defaultSettings());
});

test("current settings round-trip unchanged", () => {
	const settings = {
		...defaultSettings(),
		enabled: true,
		sources: [
			{ path: "C:\\skills\\set", routing: { mode: "all" as const, except: ["claude"] } },
			{ path: "D:\\skills\\one", routing: { mode: "only" as const, only: ["agents"] } },
		],
		skillRouting: { "D:/skills/one": { mode: "only" as const, only: ["claude"] } },
		managedLinks: { "/a/link": "D:/skills/one" },
	};
	const saved = toData(settings);
	assert.equal("targets" in saved, false);
	assert.ok(Array.isArray(saved.agentFolders));
	const again = loadSettings(JSON.parse(JSON.stringify(saved)));
	assert.equal(again.changed, false);
	assert.deepEqual(again.settings, settings);
});

test("broken entries in saved settings are repaired", () => {
	const { settings, changed } = loadSettings({
		version: 3,
		enabled: true,
		requireSkillMd: false,
		sources: [
			{ path: " C:\\skills ", routing: { mode: "only", only: ["a", 1] } },
			{ path: "" },
			{ path: 3 },
			{ path: "C:\\skills" },
		],
		agentFolders: [
			{ id: "a", label: "A", kind: "claude", path: "~/.claude" },
			{ id: "a", path: "~/b" },
			{ path: 3 },
		],
		skillRouting: { "C:/skills/x": { mode: "nope" } },
		hiddenSuggestions: ["~/.x", 2],
		managedLinks: { "/l": "/d", bad: 3 },
	});
	assert.equal(changed, true);
	assert.deepEqual(settings.sources, [{ path: "C:\\skills", routing: { mode: "only", only: ["a"] } }]);
	assert.deepEqual(
		settings.targets.map((t) => [t.id, t.label, t.kind, t.enabled]),
		[
			["a", "A", "claude", true],
			["b", "~/b", "folder", true],
		],
	);
	assert.deepEqual(settings.skillRouting, { "C:/skills/x": { mode: "all", except: [] } });
	assert.deepEqual(settings.hiddenSuggestions, ["~/.x"]);
	assert.deepEqual(settings.managedLinks, { "/l": "/d" });
});

test("old single-folder settings are not migrated: only targets and switches are kept", () => {
	const v2 = {
		version: 2,
		enabled: true,
		skillsFolder: "skills",
		requireSkillMd: true,
		agentFolders: [{ id: "claude", label: "Claude Code", kind: "claude", path: "~/.claude", enabled: true }],
		groups: [{ folder: "", routing: { mode: "all", except: [] } }],
		skillRouting: { "skills/x": { mode: "only", only: ["claude"] } },
		managedLinks: { "/l": "/d" },
	};
	const { settings, changed } = loadSettings(v2);
	assert.equal(changed, true);
	assert.equal(settings.version, SETTINGS_VERSION);
	assert.deepEqual(settings.sources, []);
	assert.deepEqual(settings.targets.map((t) => t.id), ["claude"]);
	assert.deepEqual(settings.skillRouting, { "skills/x": { mode: "only", only: ["claude"] } });
	const saved = toData(settings);
	assert.equal("skillsFolder" in saved, false);
	assert.equal("groups" in saved, false);
	assert.equal("targets" in saved, false);
});

test("new targets get readable ids and names", () => {
	assert.deepEqual(targetFor("~/.claude-work", "claude", ["claude"]), {
		id: "claude-work",
		label: "Claude Code（work）",
		kind: "claude",
		path: "~/.claude-work",
		enabled: true,
	});
	// A skills folder given for a profile is taken as its config folder.
	assert.equal(targetFor("~/.claude-work/skills/", "claude", []).path, "~/.claude-work");
	assert.equal(targetFor("~/.claude", "claude", ["claude"]).id, "claude-2");
	assert.deepEqual(targetFor("~/.my-agent/skills", "folder", []), {
		id: "my-agent",
		label: "~/.my-agent/skills",
		kind: "folder",
		path: "~/.my-agent/skills",
		enabled: true,
	});
	assert.deepEqual(targetFor("~/.gemini/config/skills", "folder", ["antigravity"]), {
		id: "antigravity-2",
		label: "Antigravity",
		kind: "folder",
		path: "~/.gemini/config/skills",
		enabled: true,
	});
	assert.equal(claudeLabel("/opt/profiles/claude-home"), "Claude Code（home）");
	assert.equal(claudeLabel("${CLAUDE_CONFIG_DIR}"), "Claude Code（${CLAUDE_CONFIG_DIR}）");
	assert.equal(resolveTarget({ kind: "claude", path: "~/.claude" }, env).path, path.join(home, ".claude", "skills"));
	assert.equal(resolveTarget({ kind: "folder", path: "~/.agents/skills" }, env).path, path.join(home, ".agents", "skills"));
});