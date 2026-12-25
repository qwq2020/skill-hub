import * as path from "path";
import type { Env } from "./fsys.ts";
import type { Routing, Source } from "./model.ts";
import { inside, literalPath, resolvePath, samePath, tildify, toPosix } from "./paths.ts";

interface FolderSettings {
	sources?: Source[];
	skillRouting?: Record<string, Routing>;
}

const folded = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);

/**
 * Follows a rename of a folder inside the vault (Obsidian reports vault-relative paths). A source folder
 * that is the renamed folder or lies inside it gets its path updated; per-skill routing keys, which are
 * absolute paths with "/" separators, follow renames of the skill and its parents too.
 */
export function followFolderRename(settings: FolderSettings, vaultPath: string, env: Env, oldPath: string, newPath: string): boolean {
	const oldAbs = path.resolve(vaultPath, oldPath);
	const newAbs = path.resolve(vaultPath, newPath);
	let changed = false;

	for (const source of settings.sources ?? []) {
		const resolved = resolvePath(source.path, env);
		if (resolved.error !== undefined) continue;
		if (samePath(resolved.path, oldAbs) || inside(oldAbs, resolved.path)) {
			const next = path.join(newAbs, path.relative(oldAbs, resolved.path));
			const written = literalPath(tildify(next, env.home));
			if (written !== source.path) {
				source.path = written;
				changed = true;
			}
		}
	}

	if (settings.skillRouting) {
		const oldKey = toPosix(oldAbs);
		const newKey = toPosix(newAbs);
		const oldFold = folded(oldKey);
		const moved: Record<string, Routing> = {};
		for (const [key, routing] of Object.entries(settings.skillRouting)) {
			const keyFold = folded(key);
			let next = key;
			if (keyFold === oldFold) next = newKey;
			else if (keyFold.startsWith(oldFold + "/")) next = newKey + key.slice(oldKey.length);
			if (next !== key) changed = true;
			moved[next] = routing;
		}
		settings.skillRouting = moved;
	}
	return changed;
}

/** Whether a changed path (absolute) is a source folder, inside one, or contains one. */
export function affectsSources(settings: FolderSettings, env: Env, changedPath: string): boolean {
	for (const source of settings.sources ?? []) {
		const resolved = resolvePath(source.path, env);
		if (resolved.error !== undefined) continue;
		const dir = resolved.path;
		if (samePath(dir, changedPath) || inside(dir, changedPath) || inside(changedPath, dir)) return true;
	}
	return false;
}