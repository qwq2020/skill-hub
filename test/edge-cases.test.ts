// Planner edge cases: folders reached through symlinks, ownership boundaries, removing one target,
// case-insensitive volumes, held per-skill choices and unreadable folders.
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { type Target, type TargetKind } from "../src/model.ts";
import { toPosix } from "../src/paths.ts";
import { type Context, type SyncConfig, apply, collectManagedLinks, plan, planRemoval } from "../src/sync.ts";
import { FakeFs, fakeEnv } from "./fakefs.ts";

const root = path.resolve("/fake");
const home = path.join(root, "home");
const at = (...parts: string[]) => path.join(home, ...parts);
const srcA = path.join(root, "projects/a/skills");
const srcB = path.join(root, "projects/b/skills");
const target = (id: string, kind: TargetKind, p: string, enabled = true): Target => ({ id, label: id, kind, path: p, enabled });
const rel = (ops: { kind: string; link: string }[]) => ops.map((op) => `${op.kind} ${path.relative(home, op.link).split(path.sep).join("/")}`);

function setup(fs: FakeFs) {
	const ctx: Context = { fs, env: fakeEnv(home) };
	const cfg: SyncConfig = {
		requireSkillMd: true,
		targets: [target("agents", "folder", "~/.agents/skills"), target("claude", "claude", "~/.claude")],
		sources: [
			{ path: srcA, routing: { mode: "all", except: [] } },
			{ path: srcB, routing: { mode: "only", only: ["claude"] } },
		],
		skillRouting: {},
	};
	return { ctx, cfg };
}

// Common setup: ~/.claude/skills is a symlink to ~/.agents/skills, so both default targets are one folder.
function aliased() {
	const fs = new FakeFs();
	fs.dir(srcA).dir(srcB);
	fs.file(path.join(srcA, "review/SKILL.md")).file(path.join(srcB, "journal/SKILL.md"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).link(at(".claude/skills"), at(".agents/skills"));
	return { fs, ...setup(fs) };
}

test("targets that resolve to one folder through a symlink settle after one sync", () => {
	const { fs, ctx, cfg } = aliased();
	assert.deepEqual(apply(plan(cfg, ctx), fs).failed, []);
	assert.deepEqual(rel(plan(cfg, ctx)), []);
});

test("switching off one of two aliased targets does not delete the other's links", () => {
	const { fs, ctx, cfg } = aliased();
	apply(plan(cfg, ctx), fs);
	apply(plan(cfg, ctx), fs);
	apply(plan(cfg, ctx), fs);
	cfg.targets[1].enabled = false; // the Claude profile is off, ~/.agents/skills still wants review
	assert.deepEqual(rel(plan(cfg, ctx)).filter((op) => op.endsWith("/review")), []);
});

test("a link into a project folder outside the configured sources is never claimed", () => {
	const fs = new FakeFs();
	fs.dir(srcA).file(path.join(srcA, "review/SKILL.md")).dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	const other = path.join(root, "other-project/skills/x");
	fs.file(path.join(other, "SKILL.md"));
	fs.link(at(".claude/skills/x"), other);
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	cfg.targets = [target("agents", "folder", "~/.agents/skills")];
	const ops = plan(cfg, ctx);
	assert.deepEqual(rel(ops), ["create .agents/skills/review"]);
	assert.deepEqual(apply(ops, fs).failed, []);
	assert.deepEqual(collectManagedLinks(cfg, ctx), { [at(".agents/skills/review")]: path.join(srcA, "review") });
});

test("a hand-made link to a non-skill folder inside a source is left alone", () => {
	const fs = new FakeFs();
	fs.dir(srcA).file(path.join(srcA, "review/SKILL.md")).dir(path.join(srcA, "Notes/project"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	fs.link(at(".claude/skills/project-notes"), path.join(srcA, "Notes/project"));
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	apply(plan(cfg, ctx), fs);
	assert.equal(fs.kind(at(".claude/skills/project-notes")), "link");
	assert.equal(Object.keys(collectManagedLinks(cfg, ctx)).some((l) => l.includes("project-notes")), false);
});

test("removing one target plans only removals in that target", () => {
	const fs = new FakeFs();
	fs.dir(srcA).file(path.join(srcA, "review/SKILL.md"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	fs.file(at(".claude-work/.claude.json")).dir(at(".claude-work/skills"));
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	cfg.targets.push(target("work", "claude", "~/.claude-work"));
	apply(plan(cfg, ctx), fs);
	fs.file(path.join(srcA, "lint/SKILL.md")); // not synced yet
	assert.deepEqual(rel(planRemoval(cfg, ctx, ["work"])), ["remove .claude-work/skills/review"]);
});

class PartlyUnreadableFs extends FakeFs {
	unreadable = new Set<string>();
	list(dir: string): string[] | null {
		// A listing that comes back empty although the folder has entries.
		return this.unreadable.has(path.resolve(dir)) ? [] : super.list(dir);
	}
}

test("a target folder that cannot be listed keeps its recorded links", () => {
	const fs = new PartlyUnreadableFs();
	fs.dir(srcA).file(path.join(srcA, "review/SKILL.md"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	apply(plan(cfg, ctx), fs);
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	const before = Object.keys(cfg.managedLinks).filter((l) => l.includes(".claude"));
	assert.equal(before.length, 1);
	fs.unreadable.add(at(".claude/skills"));
	const after = Object.keys(collectManagedLinks(cfg, ctx)).filter((l) => l.includes(".claude"));
	assert.deepEqual(after, before);
});

test("removing one of two aliased targets removes only what the other does not want", () => {
	const { fs, ctx, cfg } = aliased();
	apply(plan(cfg, ctx), fs);
	// journal goes only to the Claude profile; review goes to both and stays.
	assert.deepEqual(rel(planRemoval(cfg, ctx, ["claude"])), ["remove .agents/skills/journal"]);
	assert.deepEqual(rel(planRemoval(cfg, ctx)).sort(), ["remove .agents/skills/journal", "remove .agents/skills/review"]);
});

class UnreadableFs extends FakeFs {
	unreadable = new Set<string>();
	list(dir: string): string[] | null {
		return this.unreadable.has(path.resolve(dir)) ? null : super.list(dir);
	}
}

test("a target folder that cannot be read is reported and left unchanged", () => {
	const fs = new UnreadableFs();
	fs.dir(srcA).dir(srcB);
	fs.file(path.join(srcA, "review/SKILL.md"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	apply(plan(cfg, ctx), fs);
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	fs.unreadable.add(at(".claude/skills"));
	cfg.sources[0].routing = { mode: "only", only: ["agents"] };
	const ops = plan(cfg, ctx);
	assert.deepEqual(
		ops.map((op) => [op.kind, op.link, op.kind === "conflict" ? op.reason : ""]),
		[["conflict", at(".claude/skills"), "无法读取该文件夹，因此未做任何修改"]],
	);
	assert.deepEqual(collectManagedLinks(cfg, ctx), cfg.managedLinks);
});

function caseInsensitive() {
	const fs = new FakeFs({ ignoreCase: true });
	fs.dir(srcA).dir(srcB);
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	return { fs, ...setup(fs) };
}

test("skills whose names differ only in case are a clash where the folder ignores case", () => {
	const { fs, ctx, cfg } = caseInsensitive();
	fs.file(path.join(srcA, "Lint/SKILL.md")).file(path.join(srcB, "lint/SKILL.md"));
	const ops = plan(cfg, ctx);
	const clash = ops.filter((op) => op.kind === "conflict");
	assert.deepEqual(clash.map((op) => op.target), ["claude"]);
	assert.match(clash[0].kind === "conflict" ? clash[0].reason : "", /只有大小写不同/);
	assert.deepEqual(apply(ops, fs).failed, []);
	assert.deepEqual(Object.keys(fs.links(at(".claude/skills"))), ["Lint"]);
	assert.deepEqual(plan(cfg, ctx).filter((op) => op.kind !== "conflict"), []);
});

test("a rename that changes only letter case replaces the link in one sync", () => {
	const { fs, ctx, cfg } = caseInsensitive();
	fs.file(path.join(srcA, "Review/SKILL.md"));
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	apply(plan(cfg, ctx), fs);
	fs.drop(path.join(srcA, "Review")).file(path.join(srcA, "review/SKILL.md"));
	assert.deepEqual(rel(plan(cfg, ctx)).sort(), [
		"create .agents/skills/review",
		"create .claude/skills/review",
		"remove .agents/skills/Review",
		"remove .claude/skills/Review",
	].sort());
	assert.deepEqual(apply(plan(cfg, ctx), fs).failed, []);
	assert.deepEqual(Object.keys(fs.links(at(".claude/skills"))), ["review"]);
	assert.deepEqual(plan(cfg, ctx), []);
});

test("while a per-skill choice has no skill, new skills next to it are linked nowhere", () => {
	const fs = new FakeFs();
	fs.dir(srcA);
	fs.file(path.join(srcA, "review/SKILL.md")).file(path.join(srcA, "journal/SKILL.md"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	const journalKey = toPosix(path.join(srcA, "journal"));
	cfg.skillRouting = { [journalKey]: { mode: "only", only: ["claude"] } };
	apply(plan(cfg, ctx), fs);
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	// Renamed outside Obsidian: the choice stays on the old path.
	fs.drop(path.join(srcA, "journal")).file(path.join(srcA, "diary/SKILL.md"));
	const ops = plan(cfg, ctx);
	assert.deepEqual(rel(ops.filter((op) => op.kind !== "conflict")), ["remove .claude/skills/journal"]);
	const held = ops.filter((op) => op.kind === "conflict");
	assert.deepEqual(held.map((op) => [op.name, op.target]), [["diary", null]]);
	assert.match(held[0].kind === "conflict" ? held[0].reason : "", /单独设置仍为 .*journal 保留/);
	// Handing the choice to the renamed skill sends it where the old one went.
	cfg.skillRouting = { [toPosix(path.join(srcA, "diary"))]: cfg.skillRouting[journalKey] };
	assert.deepEqual(rel(plan(cfg, ctx)), ["remove .claude/skills/journal", "create .claude/skills/diary"]);
});

test("skills that were already linked are not held back", () => {
	const fs = new FakeFs();
	fs.dir(srcA).file(path.join(srcA, "review/SKILL.md"));
	fs.dir(at(".agents/skills")).file(at(".claude/settings.json")).dir(at(".claude/skills"));
	const { ctx, cfg } = setup(fs);
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	apply(plan(cfg, ctx), fs);
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	cfg.skillRouting = { [toPosix(path.join(srcA, "gone"))]: { mode: "only", only: [] } };
	assert.deepEqual(plan(cfg, ctx), []);
});