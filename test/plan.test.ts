// Planner tests against an in-memory filesystem: multi-source discovery, routing, cleanup and ownership.
import assert from "node:assert/strict";
import * as path from "node:path";
import { beforeEach, test } from "node:test";
import { findClaudeConfigs, unlinkedClaudeConfigs, unlistedAgentFolders } from "../src/discover.ts";
import { type Target, type TargetKind, setMode, setRoute } from "../src/model.ts";
import { literalPath, resolvePath, toPosix } from "../src/paths.ts";
import { noticeLines, previewSections } from "../src/report.ts";
import { type Context, type Op, type SyncConfig, apply, collectManagedLinks, listSkills, plan, planRemoval } from "../src/sync.ts";
import { FakeFs, fakeEnv } from "./fakefs.ts";

const root = path.resolve("/fake");
const home = path.join(root, "home");
const at = (...parts: string[]) => path.join(home, ...parts);
const skillsOf = (config: string) => at(config, "skills");
const srcA = path.join(root, "projects/a/skills");
const srcB = path.join(root, "projects/b/skills");

let fs: FakeFs;
let ctx: Context;
let cfg: SyncConfig;

const target = (id: string, kind: TargetKind, p: string, enabled = true): Target => ({ id, label: id, kind, path: p, enabled });
const skill = (base: string, name: string, withSkillMd = true) => (withSkillMd ? fs.file(path.join(base, name, "SKILL.md")) : fs.dir(path.join(base, name)));
const singleSkill = (dir: string) => fs.file(path.join(dir, "SKILL.md"));
const sync = () => apply(plan(cfg, ctx), fs);
const linked = (dir: string) => fs.links(dir);
const kinds = (ops: Op[]) => ops.map((op) => `${op.kind} ${path.relative(home, op.link).split(path.sep).join("/")}`);
const conflictOf = (ops: Op[]) => ops.filter((op) => op.kind === "conflict");

beforeEach(() => {
	fs = new FakeFs();
	fs.dir(srcA).dir(srcB);
	fs.dir(at(".agents/skills"));
	fs.file(at(".claude/settings.json")).dir(at(".claude/skills"));
	fs.file(at(".claude-work/.claude.json")).dir(at(".claude-work/skills"));
	ctx = { fs, env: fakeEnv(home) };
	cfg = {
		requireSkillMd: true,
		targets: [target("agents", "folder", "~/.agents/skills"), target("claude", "claude", "~/.claude"), target("work", "claude", "~/.claude-work")],
		sources: [
			{ path: srcA, routing: { mode: "all", except: [] } },
			{ path: srcB, routing: { mode: "only", only: ["claude"] } },
		],
		skillRouting: {},
	};
});

test("links every skill found under each source folder, routed per source", () => {
	skill(srcA, "review");
	skill(srcA, "draft", false);
	fs.dir(path.join(srcA, ".hidden"));
	skill(srcB, "journal");
	assert.deepEqual(sync().failed, []);
	assert.deepEqual(linked(at(".agents/skills")), { review: path.join(srcA, "review") });
	assert.deepEqual(linked(skillsOf(".claude")), { journal: path.join(srcB, "journal"), review: path.join(srcA, "review") });
	assert.deepEqual(linked(skillsOf(".claude-work")), { review: path.join(srcA, "review") });
	assert.deepEqual(plan(cfg, ctx), []);
});

test("a source folder that has SKILL.md itself is one skill, and its subfolders are not scanned", () => {
	const one = path.join(root, "projects/one/my-skill");
	singleSkill(one);
	skill(one, "nested");
	cfg.sources = [{ path: one, routing: { mode: "all", except: [] } }];
	sync();
	assert.deepEqual(linked(at(".agents/skills")), { "my-skill": one });
	assert.deepEqual(Object.keys(linked(skillsOf(".claude"))), ["my-skill"]);
	assert.equal(listSkills(cfg, ctx).length, 1);
});

test("with requireSkillMd off, every non-hidden direct subfolder counts as a skill", () => {
	cfg.requireSkillMd = false;
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	skill(srcA, "review");
	skill(srcA, "draft", false);
	fs.file(path.join(srcA, "notes.md"));
	fs.dir(path.join(srcA, ".obsidian"));
	sync();
	assert.deepEqual(Object.keys(linked(at(".agents/skills"))).sort(), ["draft", "review"]);
});

test("a target added later joins sources routed to all, not sources routed to a selection", () => {
	skill(srcA, "review");
	skill(srcB, "journal");
	sync();
	fs.dir(at(".cursor/skills"));
	cfg.targets.push(target("cursor", "folder", "~/.cursor/skills"));
	assert.deepEqual(kinds(plan(cfg, ctx)), ["create .cursor/skills/review"]);
});

test("the same skill reached through nested or duplicate sources counts once", () => {
	skill(srcA, "review");
	cfg.sources = [
		{ path: srcA, routing: { mode: "all", except: [] } },
		{ path: path.join(srcA, "review"), routing: { mode: "only", only: ["claude"] } },
		{ path: srcA.replaceAll("/", path.sep) + path.sep, routing: { mode: "all", except: ["agents"] } },
	];
	assert.deepEqual(listSkills(cfg, ctx).map((s) => s.name), ["review"]);
	sync();
	assert.deepEqual(Object.keys(linked(at(".agents/skills"))), ["review"]);
	assert.deepEqual(kinds(plan(cfg, ctx)), []);
});

test("source paths expand ~ and environment variables, and report unset variables", () => {
	const homeSkills = path.join(home, "my-skills");
	skill(homeSkills, "home-skill");
	cfg.sources = [{ path: "~/my-skills", routing: { mode: "all", except: [] } }];
	cfg.targets = [target("agents", "folder", "~/.agents/skills")];
	sync();
	assert.deepEqual(linked(at(".agents/skills")), { "home-skill": path.join(homeSkills, "home-skill") });

	fs.dir(path.join(root, "shared/project-skills"));
	skill(path.join(root, "shared/project-skills"), "shared");
	ctx.env.vars.SKILL_HOME = path.join(root, "shared");
	cfg.sources.push({ path: "${SKILL_HOME}/project-skills", routing: { mode: "all", except: [] } });
	cfg.sources.push({ path: "$MISSING_SKILLS/skills", routing: { mode: "all", except: [] } });
	const ops = plan(cfg, ctx);
	assert.deepEqual(kinds(ops.filter((op) => op.kind !== "conflict")), ["create .agents/skills/shared"]);
	const skipped = conflictOf(ops);
	assert.equal(skipped.length, 1);
	assert.equal(skipped[0].target, null);
	assert.equal(skipped[0].link, "$MISSING_SKILLS/skills");
	assert.match(skipped[0].kind === "conflict" ? skipped[0].reason : "", /环境变量 \$MISSING_SKILLS 未在 Obsidian 的环境中设置，因此跳过该目录/);
	assert.deepEqual(noticeLines([], skipped, [], cfg.targets, home), [
		"跳过 $MISSING_SKILLS/skills：环境变量 $MISSING_SKILLS 未在 Obsidian 的环境中设置，因此跳过该目录",
	]);
});

test("a source folder that does not exist yet is skipped without a conflict", () => {
	cfg.sources = [{ path: path.join(root, "later/skills"), routing: { mode: "all", except: [] } }];
	assert.deepEqual(plan(cfg, ctx), []);
	skill(path.join(root, "later/skills"), "fresh");
	assert.deepEqual(kinds(plan(cfg, ctx)), ["create .agents/skills/fresh", "create .claude/skills/fresh", "create .claude-work/skills/fresh"]);
});

test("a source folder that cannot be listed is reported and skipped", () => {
	class UnreadableSourceFs extends FakeFs {
		list(dir: string): string[] | null {
			return path.resolve(dir) === path.resolve(srcA) ? null : super.list(dir);
		}
	}
	const broken = new UnreadableSourceFs();
	broken.dir(srcA).dir(srcB).dir(at(".agents/skills"));
	ctx = { fs: broken, env: fakeEnv(home) };
	cfg.targets = [target("agents", "folder", "~/.agents/skills")];
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	const ops = plan(cfg, ctx);
	assert.deepEqual(
		ops.map((op) => [op.kind, op.target, op.link, op.kind === "conflict" ? op.reason : ""]),
		[["conflict", null, srcA, "无法读取该目录，因此跳过该目录"]],
	);
});

test("per-skill routing replaces its source's and moves the link when changed", () => {
	skill(srcA, "review");
	skill(srcB, "journal");
	const journalKey = toPosix(path.join(srcB, "journal"));
	cfg.skillRouting = { [journalKey]: { mode: "only", only: ["agents"] } };
	sync();
	assert.deepEqual(Object.keys(linked(at(".agents/skills"))).sort(), ["journal", "review"]);
	assert.deepEqual(Object.keys(linked(skillsOf(".claude"))), ["review"]);
	assert.deepEqual(Object.keys(linked(skillsOf(".claude-work"))), ["review"]);

	cfg.skillRouting[journalKey] = { mode: "only", only: ["work"] };
	assert.deepEqual(kinds(plan(cfg, ctx)), ["remove .agents/skills/journal", "create .claude-work/skills/journal"]);
	sync();
	delete cfg.skillRouting[journalKey];
	assert.deepEqual(kinds(plan(cfg, ctx)), ["remove .claude-work/skills/journal", "create .claude/skills/journal"]);
});

test("unrouting removes only links this plugin owns and leaves everything else alone", () => {
	skill(srcA, "review");
	sync();
	fs.dir(at(".claude-work/skills/notes"));
	fs.link(at(".claude-work/skills/tool"), path.join(root, "elsewhere/tool"));
	fs.dir(path.join(root, "other-project/docs")).link(at(".claude-work/skills/docs"), path.join(root, "other-project/docs"));
	cfg.sources[0].routing = { mode: "only", only: ["claude"] };
	assert.deepEqual(kinds(plan(cfg, ctx)), ["remove .agents/skills/review", "remove .claude-work/skills/review"]);
	sync();
	assert.deepEqual(Object.keys(fs.links(at(".claude-work/skills"))).sort(), ["docs", "tool"]);
	assert.equal(fs.kind(at(".claude-work/skills/notes")), "dir");
});

test("hand-made links into a source folder that are not skills are left alone", () => {
	skill(srcA, "review");
	fs.dir(path.join(srcA, "docs"));
	fs.link(at(".agents/skills/docs"), path.join(srcA, "docs"));
	skill(srcA, "old");
	sync();
	fs.drop(path.join(srcA, "old"));
	const ops = plan(cfg, ctx);
	// "docs" is not a skill and stays; "old" is gone but still a direct child slot of the source, so its link is cleaned.
	assert.ok(ops.some((op) => op.kind === "remove" && op.link === at(".agents/skills/old")));
	assert.equal(fs.kind(at(".agents/skills/docs")), "link");
	assert.equal(Object.keys(collectManagedLinks(cfg, ctx)).some((l) => l.endsWith(`${path.sep}docs`)), false);
});

test("an existing link to a listed skill is adopted and recorded without being recreated", () => {
	skill(srcA, "review");
	sync();
	// Fresh setup: a link made by hand points at the skill before the plugin syncs.
	const fresh = new FakeFs();
	fresh.dir(srcA).file(path.join(srcA, "review/SKILL.md")).dir(at(".agents/skills"));
	fresh.link(at(".agents/skills/review"), path.join(srcA, "review"));
	ctx = { fs: fresh, env: fakeEnv(home) };
	cfg.targets = [target("agents", "folder", "~/.agents/skills")];
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	cfg.managedLinks = {};
	assert.deepEqual(plan(cfg, ctx), []);
	assert.deepEqual(collectManagedLinks(cfg, ctx), { [at(".agents/skills/review")]: path.join(srcA, "review") });
});

test("a broken link to a vanished skill slot in a source is cleaned, broken links elsewhere are not", () => {
	skill(srcA, "review");
	fs.link(at(".agents/skills/old-skill"), path.join(srcA, "old-skill")); // direct child of a configured source, gone
	fs.link(at(".agents/skills/stray"), path.join(root, "nowhere/stray")); // unrelated broken link
	const removes = plan(cfg, ctx).filter((op) => op.kind === "remove");
	assert.deepEqual(removes.map((op) => op.link), [at(".agents/skills/old-skill")]);
	apply(plan(cfg, ctx), fs);
	assert.equal(fs.kind(at(".agents/skills/old-skill")), null);
	assert.equal(fs.kind(at(".agents/skills/stray")), "link");
});

test("same-name skills from different sources clash only where both are routed", () => {
	skill(srcA, "a");
	skill(srcB, "a");
	const conflicts = conflictOf(plan(cfg, ctx));
	assert.deepEqual(conflicts.map((op) => op.target), ["claude"]);
	const reason = conflicts[0].kind === "conflict" ? conflicts[0].reason : "";
	assert.match(reason, /同名（都叫「a」）/);
});

test("existing links this plugin does not own are reported with a reason and kept", () => {
	skill(srcA, "review");
	skill(srcA, "lint");
	const reviewKey = toPosix(path.join(srcA, "review"));
	const lintKey = toPosix(path.join(srcA, "lint"));
	cfg.skillRouting = {
		[reviewKey]: { mode: "only", only: ["claude"] },
		[lintKey]: { mode: "only", only: ["claude"] },
	};
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	cfg.targets = [target("claude", "claude", "~/.claude"), target("work", "claude", "~/.claude-work")];
	sync();
	cfg.skillRouting = {};
	const work = (name: string) => path.join(skillsOf(".claude-work"), name);
	fs.link(work("review"), path.join(skillsOf(".claude"), "review"));
	fs.link(work("lint"), path.join(root, "gone/lint"));
	const conflicts = conflictOf(plan(cfg, ctx));
	const reasons = Object.fromEntries(conflicts.map((op) => [op.name, op.kind === "conflict" ? op.reason : ""]));
	assert.deepEqual(Object.keys(reasons).sort(), ["lint", "review"]);
	assert.match(reasons.review, /已通过 .*review 链接到这个 Skill，但这条链接不是本插件管理的/);
	assert.match(reasons.lint, /失效链接/);
	sync();
	assert.equal(fs.readlink(work("review")), path.join(skillsOf(".claude"), "review"));
	assert.equal(fs.readlink(work("lint")), path.join(root, "gone/lint"));
});

test("removing a source cleans up the links recorded for it", () => {
	skill(srcA, "review");
	skill(srcB, "journal");
	sync();
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	cfg.sources = cfg.sources.filter((s) => s.path !== srcB);
	assert.deepEqual(kinds(plan(cfg, ctx)), ["remove .claude/skills/journal"]);
	sync();
	assert.deepEqual(Object.keys(linked(skillsOf(".claude"))), ["review"]);
});

test("changing a source path replaces links with links to the new folder", () => {
	skill(srcA, "review");
	sync();
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	const moved = path.join(root, "projects/a/skills-new");
	skill(moved, "review");
	cfg.sources[0].path = moved;
	const ops = plan(cfg, ctx);
	assert.deepEqual(kinds(ops).sort(), [
		"create .agents/skills/review",
		"create .claude-work/skills/review",
		"create .claude/skills/review",
		"remove .agents/skills/review",
		"remove .claude-work/skills/review",
		"remove .claude/skills/review",
	]);
	sync();
	assert.equal(fs.readlink(at(".agents/skills/review")), path.join(moved, "review"));
});

test("skills renamed or deleted outside are cleaned up on the next sync", () => {
	skill(srcA, "review");
	skill(srcA, "lint");
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	cfg.targets = [target("agents", "folder", "~/.agents/skills")];
	sync();
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	fs.drop(path.join(srcA, "lint")).drop(path.join(srcA, "review")).file(path.join(srcA, "review-v2/SKILL.md"));
	const ops = plan(cfg, ctx);
	assert.deepEqual(kinds(ops).sort(), ["create .agents/skills/review-v2", "remove .agents/skills/lint", "remove .agents/skills/review"]);
	sync();
	assert.deepEqual(linked(at(".agents/skills")), { "review-v2": path.join(srcA, "review-v2") });
});

test("removal can be limited to some targets", () => {
	skill(srcA, "review");
	sync();
	assert.deepEqual(kinds(planRemoval(cfg, ctx, ["work"])), ["remove .claude-work/skills/review"]);
	assert.equal(planRemoval(cfg, ctx).length, 3);
});

test("routing helpers keep the selection when switching modes", () => {
	const ids = ["agents", "claude", "work"];
	const all = setRoute({ mode: "all", except: [] }, "agents", false);
	assert.deepEqual(all, { mode: "all", except: ["agents"] });
	const only = setMode(all, "only", ids);
	assert.deepEqual(only, { mode: "only", only: ["claude", "work"] });
	assert.deepEqual(setMode(only, "all", ids), { mode: "all", except: ["agents"] });
	assert.deepEqual(setRoute(only, "agents", true), { mode: "only", only: ["claude", "work", "agents"] });
});

test("finds Claude Code config folders and suggests the ones not in the list", () => {
	fs.dir(at(".claude-instances/x"));
	fs.file(at(".claude.json"));
	fs.file(at(".config/claude/projects/p.jsonl"));
	fs.file(at(".config/some-tool/claude-home/settings.json"));
	fs.dir(at(".config/some-tool/claude-cache"));
	fs.file(path.join(root, "custom/.claude.json"));
	ctx.env.vars.CLAUDE_CONFIG_DIR = path.join(root, "custom");
	assert.deepEqual(findClaudeConfigs(ctx), [
		path.join(root, "custom"),
		at(".claude"),
		at(".claude-work"),
		at(".config/claude"),
		at(".config/some-tool/claude-home"),
	]);
	const targets = [target("claude", "claude", "~/.claude"), target("work", "folder", "~/.claude-work/skills")];
	assert.deepEqual(unlinkedClaudeConfigs(ctx, targets), [
		path.join(root, "custom"),
		at(".config/claude"),
		at(".config/some-tool/claude-home"),
	]);
});

test("suggests the known agent skills folders that exist and no target reaches", () => {
	const ids = (targets: Target[]) => unlistedAgentFolders(ctx, targets).map((f) => f.id);
	assert.deepEqual(ids([]), ["agents"]);
	fs.dir(at(".gemini/config/skills"));
	assert.deepEqual(ids([]), ["agents", "antigravity"]);
	assert.deepEqual(ids(cfg.targets), ["antigravity"]);
	// A target that reaches the folder through a symlink lists it too.
	fs.link(at(".antigravity-skills"), at(".gemini/config/skills"));
	assert.deepEqual(ids([...cfg.targets, target("ag", "folder", "~/.antigravity-skills")]), []);
});

test("a config folder reached through a symlink is found once and counts as linked", () => {
	fs.link(at(".config/claude"), at(".claude"));
	assert.deepEqual(findClaudeConfigs(ctx), [at(".claude"), at(".claude-work")]);
	const targets = [target("alias", "claude", "~/.config/claude")];
	assert.deepEqual(unlinkedClaudeConfigs(ctx, targets), [at(".claude-work")]);
});

test("previews and notices group changes by target and show full skill paths", () => {
	skill(srcA, "review");
	skill(srcB, "journal");
	sync();
	cfg.managedLinks = collectManagedLinks(cfg, ctx);
	cfg.targets = cfg.targets.filter((t) => t.id !== "work");
	cfg.sources[1].routing = { mode: "only", only: ["agents"] };
	const ops = plan(cfg, ctx);
	const sections = previewSections(ops, cfg.targets, home);
	assert.deepEqual(sections, [
		{ title: `claude：${path.join("~", ".claude", "skills")}`, lines: ["− journal"] },
		{ title: `${path.join("~", ".claude-work", "skills")}（已不在列表中）`, lines: ["− review"] },
		{ title: `agents：${path.join("~", ".agents", "skills")}`, lines: [`+ journal → ${path.join(srcB, "journal")}`] },
	]);
	const { done, failed } = apply(ops, fs);
	assert.deepEqual(failed, []);
	assert.deepEqual(noticeLines(done, [], failed, cfg.targets, home), [
		"claude：已取消链接 journal",
		`${path.join("~", ".claude-work", "skills")}：已取消链接 review`,
		"agents：已链接 journal",
	]);
});

test("target paths expand ~ and environment variables", () => {
	const env = fakeEnv(home, { WORK: at(".claude-work"), EMPTY: "" });
	assert.equal(resolvePath("~", env).path, home);
	assert.equal(resolvePath(" ~/.claude ", env).path, at(".claude"));
	assert.equal(resolvePath("$WORK/skills", env).path, skillsOf(".claude-work"));
	assert.equal(resolvePath("${WORK}/skills", env).path, skillsOf(".claude-work"));
	assert.match(resolvePath("$MISSING/x", env).error ?? "", /环境变量 \$MISSING 未在 Obsidian 的环境中设置/);
	assert.match(resolvePath("${EMPTY}/x", env).error ?? "", /环境变量 \$EMPTY 未在 Obsidian 的环境中设置/);
	assert.equal(resolvePath("relative/skills", env).error, "不是绝对路径");
	assert.equal(resolvePath("  ", env).error, "未填写路径");
	// "$$" is a literal "$", so any folder name can be written.
	assert.equal(resolvePath("~/$$odd/$${WORK}/$$$$", env).path, at("$odd", "${WORK}", "$$"));
	assert.equal(resolvePath("$WORK/$$WORK", env).path, path.join(at(".claude-work"), "$WORK"));
	for (const name of ["$odd", "${odd}", "a$$b", "$", "x$"])
		assert.equal(resolvePath(literalPath(`~/${name}/skills`), env).path, at(name, "skills"));

	skill(srcA, "review");
	ctx.env.vars.WORK_CONFIG = at(".claude-work");
	cfg.targets[2].path = "${WORK_CONFIG}";
	cfg.sources = [{ path: srcA, routing: { mode: "all", except: [] } }];
	assert.deepEqual(
		plan(cfg, ctx)
			.map((op) => op.link)
			.sort(),
		[at(".agents/skills/review"), skillsOf(".claude") + path.sep + "review", skillsOf(".claude-work") + path.sep + "review"].sort(),
	);
});