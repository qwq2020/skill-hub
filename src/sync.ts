// Plans and applies link changes. No Obsidian imports, and every filesystem call goes through
// FileSystem, so planning can be tested against an in-memory fake.
import * as os from "os";
import * as path from "path";
import { type Env, type FileSystem, nodeEnv, nodeFs } from "./fsys.ts";
import { type Routing, type Source, type Target, resolveTarget, routes } from "./model.ts";
import { entryKey, folderKey, pathKey, resolvePath, samePath, tildify, toPosix } from "./paths.ts";

export interface SyncConfig {
	requireSkillMd: boolean;
	sources: Source[];
	targets: Target[];
	skillRouting?: Record<string, Routing>; // absolute skill folder path with "/" separators -> routing that replaces its source's
	managedLinks?: Record<string, string>; // last observed link -> source, persisted across moves
}

export interface Context {
	fs: FileSystem;
	env: Env;
}

export const nodeContext = (): Context => ({ fs: nodeFs, env: nodeEnv() });

export interface Skill {
	name: string; // the link name
	dir: string; // absolute folder path
	key: string; // absolute folder path with "/" separators, used for per-skill routing
	routing: Routing; // default routing of the source folder it was found in
}

/** What one configured source folder turned out to be. */
export interface SourceInfo {
	source: Source;
	state: "empty" | "error" | "missing" | "single" | "set";
	dir?: string; // resolved absolute path, when the path could be resolved
	error?: string; // why the source is skipped
	skills: Skill[];
}

// `target` is the id of the target the link belongs to, or null for a folder that is no longer a target
// (and, for a conflict, for a skill that is held back everywhere).
export type Op =
	| { kind: "create"; target: string; name: string; link: string; source: string }
	| { kind: "remove"; target: string | null; name: string; link: string }
	| { kind: "conflict"; target: string | null; name: string; link: string; reason: string };

export interface PlanOptions {
	/** Plan as if these targets (or all of them) were turned off, which removes their links. */
	disable?: "all" | string[];
}

const linkDest = (fs: FileSystem, link: string): string => path.resolve(path.dirname(link), fs.readlink(link));

const linksTo = (fs: FileSystem, link: string, source: string): boolean => fs.kind(link) === "link" && samePath(linkDest(fs, link), source);

// Links this plugin creates are always named after the skill folder they point to.
const sameName = (a: string, b: string): boolean =>
	os.platform() === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

const hasSkillMd = (fs: FileSystem, dir: string): boolean => fs.exists(path.join(dir, "SKILL.md"));

const skillAt = (source: Source, dir: string, name: string): Skill => ({
	name,
	dir,
	key: toPosix(dir),
	routing: source.routing,
});

/**
 * Reads one configured source folder. A folder that has SKILL.md itself is one skill; otherwise each
 * direct subfolder is a skill (only subfolders with SKILL.md when requireSkillMd is on). A missing
 * folder yields no skills until it exists.
 */
export function scanSource(source: Source, requireSkillMd: boolean, { fs, env }: Context): SourceInfo {
	const written = source.path.trim();
	if (!written) return { source, state: "empty", skills: [] };
	const resolved = resolvePath(written, env);
	if (resolved.error !== undefined) return { source, state: "error", error: resolved.error, skills: [] };
	const dir = resolved.path;
	if (!fs.isDir(dir)) return { source, state: "missing", dir, skills: [] };
	if (hasSkillMd(fs, dir)) return { source, state: "single", dir, skills: [skillAt(source, dir, path.basename(dir))] };
	const names = fs.list(dir);
	if (names === null) return { source, state: "error", dir, error: "无法读取该目录", skills: [] };
	const skills: Skill[] = [];
	for (const name of names.sort()) {
		if (name.startsWith(".")) continue;
		const child = path.join(dir, name);
		if (fs.kind(child) !== "dir") continue;
		if (requireSkillMd && !hasSkillMd(fs, child)) continue;
		skills.push(skillAt(source, child, name));
	}
	return { source, state: "set", dir, skills };
}

// Skills from several sources, in source order. The same folder reached twice (for example when a
// parent folder and one of its children are both listed) counts once, under the first source.
function collectSkills(infos: SourceInfo[], fs: FileSystem): Skill[] {
	const skills: Skill[] = [];
	const seen = new Set<string>();
	for (const info of infos) {
		for (const skill of info.skills) {
			const key = folderKey(fs, skill.dir);
			if (seen.has(key)) continue;
			seen.add(key);
			skills.push(skill);
		}
	}
	return skills;
}

/** Every skill folder found in the configured sources, in source order. */
export function listSkills(cfg: Pick<SyncConfig, "sources" | "requireSkillMd">, ctx: Context): Skill[] {
	return collectSkills(cfg.sources.map((source) => scanSource(source, cfg.requireSkillMd, ctx)), ctx.fs);
}

export const effectiveRouting = (cfg: Pick<SyncConfig, "skillRouting">, skill: Skill): Routing =>
	cfg.skillRouting?.[skill.key] ?? skill.routing;

// Shown path for a skill routing key (stored with "/" separators).
const shownKey = (key: string, home: string): string => tildify(key.split("/").join(path.sep), home);

/**
 * Per-skill routing is keyed by the skill's absolute path and follows renames made in Obsidian. A rename
 * made elsewhere (Explorer, git, a sync client) looks like one skill gone and a new one, which would
 * fall back to its source's routing. So while a per-skill choice has no skill, new skills in the same
 * folder are held back, linked nowhere, until the choice is moved to one of them or forgotten.
 * "New" means no recorded link points to it yet. Returns skill key -> the orphaned key holding it.
 */
export function heldSkills(cfg: Pick<SyncConfig, "skillRouting" | "managedLinks">, skills: Skill[]): Map<string, string> {
	const overrides = cfg.skillRouting ?? {};
	const found = new Set(skills.map((s) => s.key));
	const orphans = Object.keys(overrides).filter((key) => !found.has(key));
	const held = new Map<string, string>();
	if (!orphans.length) return held;
	const linked = new Set(Object.values(cfg.managedLinks ?? {}).map(pathKey));
	for (const skill of skills) {
		if (overrides[skill.key] || linked.has(pathKey(skill.dir))) continue;
		const orphan = orphans.find((key) => path.posix.dirname(key) === path.posix.dirname(skill.key));
		if (orphan) held.set(skill.key, orphan);
	}
	return held;
}

interface Want {
	name: string;
	source: string;
	target: string;
}

interface Folder {
	key: string; // folderKey of dir
	dir: string;
	ids: string[]; // every target that resolves to this folder, through symlinks too
	active: string[]; // the enabled ones
	ignoreCase: boolean;
	wants: Map<string, Want>; // by nameKey
}

const nameKey = (folder: Folder, name: string): string => (folder.ignoreCase ? name.normalize("NFC").toLowerCase() : name);

// Resolved target folders, merged when two targets reach the same folder.
function targetFolders(cfg: SyncConfig, { fs, env }: Context, off: (t: Target) => boolean) {
	const folders = new Map<string, Folder>();
	const unresolved: { target: Target; error: string }[] = [];
	for (const target of cfg.targets) {
		const resolved = resolveTarget(target, env);
		if (resolved.error !== undefined) {
			unresolved.push({ target, error: resolved.error });
			continue;
		}
		const key = folderKey(fs, resolved.path);
		let folder = folders.get(key);
		if (!folder) {
			const ignoreCase = fs.isDir(resolved.path) && fs.ignoresCase(resolved.path);
			folder = { key, dir: resolved.path, ids: [], active: [], ignoreCase, wants: new Map() };
			folders.set(key, folder);
		}
		folder.ids.push(target.id);
		if (!off(target)) folder.active.push(target.id);
	}
	return { folders, unresolved };
}

/**
 * Which links belong to this plugin. Links are always named after the skill folder they point to.
 * A link in a target folder is ours when:
 * - it was recorded by an earlier sync pointing at the same place;
 * - it points at a skill folder that one of the configured sources lists right now;
 * - it is broken, and points at a skill slot of a configured source (a source root that was itself a
 *   skill folder, or a direct child of a source root) — a skill renamed or deleted outside Obsidian.
 * Everything else is left alone: links into other folders of a project, links repointed elsewhere,
 * and broken links in places no source points to.
 */
function ownership(cfg: SyncConfig, { fs, env }: Context, skills: Skill[]): (link: string, dest: string) => boolean {
	const recorded = new Map(Object.entries(cfg.managedLinks ?? {}).map(([link, dest]) => [entryKey(fs, link), pathKey(dest)]));
	const listed = new Set(skills.map((skill) => pathKey(skill.dir)));
	const roots: string[] = [];
	for (const source of cfg.sources) {
		const resolved = resolvePath(source.path.trim(), env);
		if (resolved.error === undefined) roots.push(resolved.path);
	}
	return (link, dest) => {
		if (!sameName(path.basename(link), path.basename(dest))) return false;
		if (recorded.get(entryKey(fs, link)) === pathKey(dest)) return true;
		if (listed.has(pathKey(dest))) return true;
		if (!fs.exists(dest) && roots.some((root) => samePath(dest, root) || samePath(path.dirname(dest), root))) return true;
		return false;
	};
}

/**
 * Each enabled target gets the skills routed to it; everything else of ours in a target is removed,
 * so disabled targets and skills routed elsewhere are cleaned up. Recorded links in folders that are no
 * longer targets are removed too. Anything else is reported and left alone.
 */
export function plan(cfg: SyncConfig, ctx: Context = nodeContext(), options: PlanOptions = {}): Op[] {
	const { fs, env } = ctx;
	const disable = options.disable;
	const off = (t: Target) => !t.enabled || disable === "all" || (disable?.includes(t.id) ?? false);
	const { folders, unresolved } = targetFolders(cfg, ctx, off);
	const conflicts: Op[] = [];
	const shown = (p: string) => tildify(p, env.home);
	for (const { target, error } of unresolved)
		if (!off(target))
			conflicts.push({ kind: "conflict", target: target.id, name: "", link: target.path, reason: `${error}，因此跳过该目录` });

	const infos = cfg.sources.map((source) => scanSource(source, cfg.requireSkillMd, ctx));
	for (const info of infos)
		if (info.state === "error")
			conflicts.push({
				kind: "conflict",
				target: null,
				name: "",
				link: info.dir ?? info.source.path,
				reason: `${info.error}，因此跳过该目录`,
			});

	const skills = collectSkills(infos, fs);
	const held = heldSkills(cfg, skills);
	for (const skill of skills) {
		const orphan = held.get(skill.key);
		if (orphan !== undefined) {
			conflicts.push({
				kind: "conflict",
				target: null,
				name: skill.name,
				link: skill.dir,
				reason: `暂不分发：单独设置仍为 ${shownKey(orphan, env.home)} 保留，但已找不到该 Skill。请在插件设置中把它用于这个 Skill，或忽略它`,
			});
			continue;
		}
		const routing = effectiveRouting(cfg, skill);
		for (const folder of folders.values()) {
			const target = folder.active.find((id) => routes(routing, id));
			if (!target) continue;
			const key = nameKey(folder, skill.name);
			const taken = folder.wants.get(key);
			const want: Want = { name: skill.name, source: skill.dir, target };
			if (!taken) folder.wants.set(key, want);
			else if (!samePath(taken.source, skill.dir)) {
				const reason =
					taken.name === skill.name
						? `${shown(taken.source)} 与 ${shown(skill.dir)} 同名（都叫「${skill.name}」）`
						: `${shown(taken.source)} 与 ${shown(skill.dir)} 只有大小写不同，而这个目录区分不了大小写`;
				// Names that differ only in case: the skill already linked here keeps its link, so a clash
				// that an earlier version left in place does not move the link to the other skill.
				const holds = taken.name !== skill.name && linksTo(fs, path.join(folder.dir, skill.name), skill.dir);
				const skipped = holds ? taken : want;
				if (holds) folder.wants.set(key, want);
				conflicts.push({ kind: "conflict", target: skipped.target, name: skipped.name, link: path.join(folder.dir, skipped.name), reason });
			}
		}
	}

	const owned = ownership(cfg, ctx, skills);
	const removes: Op[] = [];
	const creates: Op[] = [];
	for (const folder of folders.values()) {
		if (!fs.isDir(folder.dir)) continue;
		const names = fs.list(folder.dir);
		if (names === null) {
			conflicts.push({
				kind: "conflict",
				target: folder.active[0] ?? folder.ids[0],
				name: "",
				link: folder.dir,
				reason: "无法读取该文件夹，因此未做任何修改",
			});
			continue;
		}
		const present = new Map<string, string>(); // nameKey -> name on disk
		const replaced = new Set<string>(); // nameKeys whose link is removed and created again
		for (const name of names) {
			const key = nameKey(folder, name);
			present.set(key, name);
			const link = path.join(folder.dir, name);
			if (fs.kind(link) !== "link") continue;
			const dest = linkDest(fs, link);
			if (!owned(link, dest)) continue;
			const want = folder.wants.get(key);
			if (want && want.name === name && samePath(want.source, dest)) continue;
			removes.push({ kind: "remove", target: folder.active[0] ?? folder.ids[0], name, link });
			// Also a rename that changes only letter case: one remove and one create.
			if (want) replaced.add(key);
		}
		for (const [key, { name, source, target }] of folder.wants) {
			const link = path.join(folder.dir, name);
			const existing = present.get(key);
			if (existing === undefined || replaced.has(key)) {
				creates.push({ kind: "create", target, name, link, source });
				continue;
			}
			const at = path.join(folder.dir, existing);
			const dest = fs.kind(at) === "link" ? linkDest(fs, at) : null;
			if (samePath(dest, source)) continue;
			conflicts.push({ kind: "conflict", target, name, link: at, reason: conflictReason(fs, env, at, dest, source) });
		}
	}

	// A target that was removed or now points elsewhere leaves recorded links behind. Other links of
	// ours are cleaned up in the loop above. Skip this while any target path cannot be resolved: its
	// links would look abandoned when they are not.
	if (!unresolved.length) {
		const seen = new Set<string>();
		for (const link of Object.keys(cfg.managedLinks ?? {})) {
			const key = entryKey(fs, link);
			if (seen.has(key) || folders.has(folderKey(fs, path.dirname(link))) || fs.kind(link) !== "link") continue;
			seen.add(key);
			if (owned(link, linkDest(fs, link))) removes.push({ kind: "remove", target: null, name: path.basename(link), link });
		}
	}

	return [...removes, ...creates, ...conflicts];
}

function conflictReason(fs: FileSystem, env: Env, link: string, dest: string | null, source: string): string {
	if (dest === null) return "这里已有一个同名的文件夹或文件，且不是本插件管理的";
	const shown = tildify(dest, env.home);
	const real = fs.realpath(link);
	if (real && samePath(real, fs.realpath(source)))
		return `已通过 ${shown} 链接到这个 Skill，但这条链接不是本插件管理的；删除它后本插件才能接管`;
	if (!fs.exists(link)) return `这是一条指向 ${shown} 的失效链接，且不是本插件创建的；删除它后本插件才能创建链接`;
	return `已指向 ${shown}，但不是本插件管理的链接`;
}

/**
 * The links this plugin manages, observed on disk, including existing installations and operations that
 * failed. Records for unavailable folders, and for folders that cannot be read, are kept so they can be
 * repaired or cleaned up later.
 */
export function collectManagedLinks(cfg: SyncConfig, ctx: Context = nodeContext()): Record<string, string> {
	const { fs } = ctx;
	const managed = { ...cfg.managedLinks };
	const owned = ownership(cfg, ctx, listSkills(cfg, ctx));
	const { folders, unresolved } = targetFolders(cfg, ctx, () => false);
	for (const folder of folders.values()) {
		if (!fs.isDir(folder.dir)) continue;
		const names = fs.list(folder.dir);
		if (names === null) continue;
		// Look at every listed entry and at every recorded link directly, so a listing that comes back
		// short never drops a record of a link that is still there.
		const candidates = new Map(names.map((name) => [entryKey(fs, path.join(folder.dir, name)), path.join(folder.dir, name)]));
		for (const link of Object.keys(managed)) {
			if (folderKey(fs, path.dirname(link)) !== folder.key) continue;
			delete managed[link];
			const key = entryKey(fs, link);
			if (!candidates.has(key)) candidates.set(key, link);
		}
		for (const link of candidates.values()) {
			if (fs.kind(link) !== "link") continue;
			const dest = linkDest(fs, link);
			if (owned(link, dest)) managed[link] = dest;
		}
	}
	// Folders that are no longer targets: forget links that are gone, so cleanup ends once it succeeds.
	if (!unresolved.length)
		for (const [link, dest] of Object.entries(managed)) {
			const dir = path.dirname(link);
			if (folders.has(folderKey(fs, dir)) || !fs.isDir(dir)) continue;
			if (fs.kind(link) !== "link" || !samePath(linkDest(fs, link), dest)) delete managed[link];
		}
	return managed;
}

/**
 * Plan that removes every link this vault owns, or only those in the folders of the given targets.
 * It never creates links, and removing one target leaves pending changes elsewhere for the next sync.
 */
export function planRemoval(cfg: SyncConfig, ctx: Context = nodeContext(), ids?: string[]): Op[] {
	const removes = plan(cfg, ctx, { disable: ids ?? "all" }).filter((op) => op.kind === "remove");
	if (!ids) return removes;
	const { fs, env } = ctx;
	const dirs = new Set(
		cfg.targets
			.filter((t) => ids.includes(t.id))
			.flatMap((t) => {
				const resolved = resolveTarget(t, env);
				return resolved.error === undefined ? [folderKey(fs, resolved.path)] : [];
			}),
	);
	return removes.filter((op) => dirs.has(folderKey(fs, path.dirname(op.link))));
}

export function apply(ops: Op[], fs: FileSystem = nodeFs): { done: Op[]; failed: { op: Op; error: string }[] } {
	const done: Op[] = [];
	const failed: { op: Op; error: string }[] = [];
	for (const op of ops) {
		try {
			if (op.kind === "remove") fs.unlink(op.link);
			else if (op.kind === "create") fs.symlink(op.source, op.link);
			else continue;
			done.push(op);
		} catch (e) {
			failed.push({ op, error: e instanceof Error ? e.message : String(e) });
		}
	}
	return { done, failed };
}