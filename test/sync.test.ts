import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { nodeFs } from "../src/fsys.ts";
import { toPosix } from "../src/paths.ts";
import { type SyncConfig, apply, collectManagedLinks, plan, planRemoval } from "../src/sync.ts";
import { affectsSources, followFolderRename } from "../src/rename.ts";
import { fakeEnv } from "./fakefs.ts";

let tmp: string;
let cfg: SyncConfig;
let srcA: string;
let srcB: string;
const agent = (name: string) => path.join(tmp, name);
const skill = (root: string, name: string, withSkillMd = true) => {
	fs.mkdirSync(path.join(root, name), { recursive: true });
	if (withSkillMd) fs.writeFileSync(path.join(root, name, "SKILL.md"), "");
};
const singleSkill = (dir: string, withSkillMd = true) => {
	fs.mkdirSync(dir, { recursive: true });
	if (withSkillMd) fs.writeFileSync(path.join(dir, "SKILL.md"), "");
};
const links = (name: string) =>
	Object.fromEntries(
		fs
			.readdirSync(agent(name))
			.filter((n) => fs.lstatSync(path.join(agent(name), n)).isSymbolicLink())
			.map((n) => [n, path.relative(tmp, fs.readlinkSync(path.join(agent(name), n))).split(path.sep).join("/")]),
	);
const sync = () => apply(plan(cfg));

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-hub-")));
	srcA = path.join(tmp, "projects/a/skills");
	srcB = path.join(tmp, "projects/b/skills");
	fs.mkdirSync(srcA, { recursive: true });
	fs.mkdirSync(srcB, { recursive: true });
	fs.mkdirSync(agent("claude"));
	fs.mkdirSync(agent("codex"));
	cfg = {
		requireSkillMd: true,
		targets: [
			{ id: "claude", label: "Claude", kind: "folder", path: agent("claude"), enabled: true },
			{ id: "codex", label: "Codex", kind: "folder", path: agent("codex"), enabled: true },
		],
		sources: [
			{ path: srcA, routing: { mode: "all", except: [] } },
			{ path: srcB, routing: { mode: "only", only: ["claude"] } },
		],
		skillRouting: {},
	};
});

test("links skills from several source folders, routed per source", () => {
	skill(srcA, "a");
	skill(srcB, "b");
	skill(srcA, "draft", false);
	sync();
	assert.deepEqual(links("claude"), { a: "projects/a/skills/a", b: "projects/b/skills/b" });
	assert.deepEqual(links("codex"), { a: "projects/a/skills/a" });
});

test("a source that is itself a skill folder is linked by its own name", () => {
	const one = path.join(tmp, "projects/one/my-skill");
	singleSkill(one);
	cfg.sources = [{ path: one, routing: { mode: "all", except: [] } }];
	sync();
	assert.deepEqual(links("claude"), { "my-skill": "projects/one/my-skill" });
	assert.deepEqual(links("codex"), { "my-skill": "projects/one/my-skill" });
	assert.deepEqual(plan(cfg), []);
});

test("follows renames, deletions and SKILL.md removal on the next sync", () => {
	skill(srcA, "a");
	skill(srcA, "b");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	sync();
	cfg.managedLinks = collectManagedLinks(cfg);
	fs.renameSync(path.join(srcA, "a"), path.join(srcA, "a2"));
	fs.rmSync(path.join(srcA, "b/SKILL.md"));
	sync();
	assert.deepEqual(links("claude"), { a2: "projects/a/skills/a2" });
	assert.deepEqual(plan(cfg), []);
});

test("leaves foreign entries alone and reports them", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	fs.mkdirSync(path.join(agent("claude"), "a"));
	fs.symlinkSync(tmp, path.join(agent("codex"), "other"), "junction");
	const ops = plan(cfg);
	assert.deepEqual(
		ops.map((op) => op.kind),
		["create", "conflict"],
	);
	apply(ops);
	assert.ok(fs.lstatSync(path.join(agent("claude"), "a")).isDirectory());
	assert.deepEqual(Object.keys(links("codex")).sort(), ["a", "other"]);
});

test("reports name clashes between sources", () => {
	skill(srcA, "a");
	skill(srcB, "a");
	const conflicts = plan(cfg).filter((op) => op.kind === "conflict");
	assert.equal(conflicts.length, 1);
	assert.equal(conflicts[0].target, "claude");
});

test("cleans up disabled targets, changed source folders and on removal", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	sync();
	cfg.targets[1].enabled = false;
	sync();
	assert.deepEqual(links("codex"), {});
	// The plugin records its links after every sync, so links into the old source folder stay ours.
	cfg.managedLinks = collectManagedLinks(cfg);
	const other = path.join(tmp, "projects/other/skills");
	skill(other, "x");
	cfg.sources = [{ path: other, routing: { mode: "all", except: [] } }];
	sync();
	assert.deepEqual(links("claude"), { x: "projects/other/skills/x" });
	assert.deepEqual(apply(planRemoval(cfg)).failed, []);
	assert.deepEqual(links("claude"), {});
	assert.ok(fs.existsSync(path.join(other, "x/SKILL.md")));
});

test("skips missing targets", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	cfg.targets.push({ id: "missing", label: "Missing", kind: "folder", path: agent("missing"), enabled: true });
	sync();
	assert.equal(fs.existsSync(agent("missing")), false);
});

test("repairs tracked links after its source folder is moved and the path updated", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	sync();
	cfg.managedLinks = collectManagedLinks(cfg);
	const moved = path.join(tmp, "projects/a/skills-moved");
	fs.renameSync(srcA, moved);
	cfg.sources[0].path = moved;
	assert.deepEqual(sync().failed, []);
	assert.equal(fs.realpathSync(path.join(agent("claude"), "a")), path.join(moved, "a"));
	assert.deepEqual(plan(cfg), []);
});

test("preserves untracked broken links and links repointed by the user", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	sync();
	cfg.managedLinks = collectManagedLinks(cfg);
	const moved = path.join(tmp, "projects/a/skills-moved");
	fs.renameSync(srcA, moved);
	cfg.sources[0].path = moved;
	fs.unlinkSync(path.join(agent("claude"), "a"));
	const foreign = path.join(tmp, "foreign-missing", "skills/a");
	fs.symlinkSync(foreign, path.join(agent("claude"), "a"), "junction");
	const foreignDest = fs.readlinkSync(path.join(agent("claude"), "a"));
	delete cfg.managedLinks[path.join(agent("codex"), "a")];
	const ops = plan(cfg);
	assert.equal(ops.length, 2);
	assert.ok(ops.every((op) => op.kind === "conflict"));
	sync();
	assert.equal(fs.readlinkSync(path.join(agent("claude"), "a")), foreignDest);
});

test("retains ownership for unavailable targets and clears removed links", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	sync();
	cfg.managedLinks = collectManagedLinks(cfg);
	fs.renameSync(agent("claude"), agent("offline"));
	assert.deepEqual(collectManagedLinks(cfg), cfg.managedLinks);
	apply(planRemoval(cfg));
	assert.deepEqual(collectManagedLinks(cfg), {
		[path.join(agent("claude"), "a")]: path.join(srcA, "a"),
	});
});

test("follows renames of source folders and their ancestors inside the vault, preserving routing", () => {
	const vault = path.join(tmp, "vault");
	const sourceDir = path.join(vault, "parent/skills");
	skill(sourceDir, "a");
	const settings = {
		sources: [{ path: sourceDir, routing: { mode: "all" as const, except: [] } }],
		skillRouting: { [toPosix(path.join(sourceDir, "a"))]: { mode: "only" as const, only: ["claude"] } },
	};
	const env = fakeEnv(path.join(tmp, "home"));
	assert.equal(affectsSources(settings, env, path.join(sourceDir, "a/SKILL.md")), true);
	assert.equal(affectsSources(settings, env, path.join(vault, "unrelated/file.md")), false);
	assert.equal(followFolderRename(settings, vault, env, "parent", "renamed"), true);
	const movedDir = path.join(vault, "renamed/skills");
	assert.equal(settings.sources[0].path, movedDir);
	assert.deepEqual(Object.keys(settings.skillRouting), [toPosix(path.join(movedDir, "a"))]);
	// Renaming the skill folder itself updates its per-skill choice key.
	assert.equal(followFolderRename(settings, vault, env, "renamed/skills/a", "renamed/skills/b"), true);
	assert.equal(settings.sources[0].path, movedDir);
	assert.deepEqual(Object.keys(settings.skillRouting), [toPosix(path.join(movedDir, "b"))]);
	assert.equal(followFolderRename(settings, vault, env, "unrelated", "other"), false);
});

test("source paths under the home folder keep the ~ form after a rename", () => {
	const fakeHome = path.join(tmp, "home");
	const sourceDir = path.join(fakeHome, "skills");
	fs.mkdirSync(sourceDir, { recursive: true });
	const settings = { sources: [{ path: "~/skills", routing: { mode: "all" as const, except: [] } }] };
	const env = fakeEnv(fakeHome);
	assert.equal(followFolderRename(settings, fakeHome, env, "skills", "renamed"), true);
	assert.equal(settings.sources[0].path, path.join("~", "renamed"));
});

test("directory links are idempotent and removal preserves the source", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	assert.deepEqual(sync().failed, []);
	const link = path.join(agent("claude"), "a");
	assert.ok(fs.lstatSync(link).isSymbolicLink());
	assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(srcA, "a")));
	assert.deepEqual(plan(cfg), []);
	assert.deepEqual(apply(planRemoval(cfg)).failed, []);
	assert.equal(fs.existsSync(link), false);
	assert.ok(fs.existsSync(path.join(srcA, "a/SKILL.md")));
});

test("Windows junctions accept equivalent source path spellings", { skip: process.platform !== "win32" }, () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	assert.deepEqual(sync().failed, []);
	for (const sourcePath of [srcA.toUpperCase(), srcA.replaceAll("\\", "/"), path.toNamespacedPath(srcA), srcA + path.sep]) {
		const variant = { ...cfg, sources: [{ path: sourcePath, routing: { mode: "all" as const, except: [] } }] };
		assert.deepEqual(plan(variant), [], sourcePath);
		assert.equal(planRemoval(variant).length, 2, sourcePath);
		assert.equal(Object.keys(collectManagedLinks(variant)).length, 2, sourcePath);
	}
});

test("a link into an unrelated project is not claimed even with the same prefix", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	const sibling = `${srcA}-other`;
	singleSkill(path.join(sibling, "a"));
	sync();
	fs.rmSync(path.join(agent("claude"), "a"), { recursive: true, force: true });
	fs.symlinkSync(path.join(sibling, "a"), path.join(agent("claude"), "a"), "junction");
	// The plugin's own link now points at the sibling project, which no configured source covers.
	assert.equal(plan(cfg).some((op) => op.kind === "remove"), false);
});

test("names that differ only in case never fail to link, whatever the volume", () => {
	skill(srcA, "Lint");
	skill(srcB, "lint");
	cfg.sources = [
		{ path: srcA, routing: { mode: "all", except: [] } },
		{ path: srcB, routing: { mode: "all", except: [] } },
	];
	const ignoresCase = nodeFs.ignoresCase(agent("claude"));
	assert.equal(nodeFs.ignoresCase(tmp), ignoresCase);
	const ops = plan(cfg);
	assert.equal(ops.filter((op) => op.kind === "conflict").length, ignoresCase ? 2 : 0);
	assert.deepEqual(apply(ops).failed, []);
	assert.deepEqual(Object.keys(links("claude")).sort(), ignoresCase ? ["Lint"] : ["Lint", "lint"]);
	assert.deepEqual(plan(cfg).filter((op) => op.kind !== "conflict"), []);
});

test("a case-only rename of a skill is relinked in one sync", () => {
	skill(srcA, "Review");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	sync();
	fs.renameSync(path.join(srcA, "Review"), path.join(srcA, "review"));
	assert.deepEqual(sync().failed, []);
	assert.deepEqual(links("claude"), { review: "projects/a/skills/review" });
	assert.deepEqual(plan(cfg), []);
});

test("two targets that reach one folder through a symlink share its links", () => {
	skill(srcA, "a");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	fs.symlinkSync(agent("claude"), agent("claude-alias"), "junction");
	cfg.targets.push({ id: "alias", label: "Alias", kind: "folder", path: agent("claude-alias"), enabled: true });
	assert.deepEqual(sync().failed, []);
	assert.deepEqual(plan(cfg), []);
	cfg.targets[0].enabled = false;
	assert.deepEqual(plan(cfg), []);
});