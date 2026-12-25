// Stored settings: defaults, validation and the current format. No Obsidian imports.
import { type Routing, type Source, type Target, defaultTargets, uniqueId } from "./model.ts";

export const SETTINGS_VERSION = 3;

// Targets are stored under their own key. Older versions ("targets", and 1.0's bare path list) are read
// as well as possible, but settings from before version 3 (single vault skills folder, groups) are not migrated.
const TARGETS_KEY = "agentFolders";

export interface Settings {
	version: number;
	enabled: boolean;
	requireSkillMd: boolean;
	sources: Source[];
	targets: Target[];
	skillRouting: Record<string, Routing>; // absolute skill folder path with "/" separators -> routing that replaces its source's
	hiddenSuggestions: string[]; // suggested folders the user dismissed
	managedLinks: Record<string, string>;
}

export const defaultSettings = (): Settings => ({
	version: SETTINGS_VERSION,
	enabled: false,
	requireSkillMd: true,
	sources: [],
	targets: defaultTargets(),
	skillRouting: {},
	hiddenSuggestions: [],
	managedLinks: {},
});

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): string[] => [...new Set(list(value).filter((x): x is string => typeof x === "string"))];
const text = (value: unknown, fallback: string): string => (typeof value === "string" ? value : fallback);
const flag = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);
const stringRecord = (value: unknown): Record<string, string> =>
	isObject(value) ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string")) : {};

function routing(value: unknown): Routing {
	if (isObject(value) && value.mode === "only") return { mode: "only", only: strings(value.only) };
	return { mode: "all", except: isObject(value) ? strings(value.except) : [] };
}

function parseTargets(value: unknown): Target[] {
	const targets: Target[] = [];
	for (const entry of list(value)) {
		if (!isObject(entry) || typeof entry.path !== "string") continue;
		const taken = targets.map((t) => t.id);
		const id = typeof entry.id === "string" && entry.id && !taken.includes(entry.id) ? entry.id : uniqueId(entry.path, taken);
		targets.push({
			id,
			label: text(entry.label, entry.path),
			kind: entry.kind === "claude" ? "claude" : "folder",
			path: entry.path,
			enabled: flag(entry.enabled, true),
		});
	}
	return targets;
}

function parseSources(value: unknown): Source[] {
	const sources: Source[] = [];
	const seen = new Set<string>();
	for (const entry of list(value)) {
		if (!isObject(entry) || typeof entry.path !== "string") continue;
		const path = entry.path.trim();
		if (!path || seen.has(path)) continue;
		seen.add(path);
		sources.push({ path, routing: routing(entry.routing) });
	}
	return sources;
}

function fromData(raw: Raw): Settings {
	const skillRouting = isObject(raw.skillRouting)
		? Object.fromEntries(Object.entries(raw.skillRouting).map(([key, value]) => [key, routing(value)]))
		: {};
	return {
		version: SETTINGS_VERSION,
		enabled: flag(raw.enabled, false),
		requireSkillMd: flag(raw.requireSkillMd, true),
		sources: parseSources(raw.sources),
		targets: parseTargets(raw[TARGETS_KEY] ?? raw.targets),
		skillRouting,
		hiddenSuggestions: strings(raw.hiddenSuggestions),
		managedLinks: stringRecord(raw.managedLinks),
	};
}

/** What is saved: the settings with targets under their storage key. */
export function toData(settings: Settings): Record<string, unknown> {
	const { targets, ...rest } = settings;
	return { ...rest, [TARGETS_KEY]: targets };
}

/**
 * Settings from saved data, and whether saving them would change the data. Broken entries are repaired
 * in memory; the plugin writes the current format with the first change or sync record.
 */
export function loadSettings(data: unknown): { settings: Settings; changed: boolean } {
	// A fresh install links nothing until sync is turned on; a missing folder is skipped until it exists.
	if (!isObject(data)) return { settings: defaultSettings(), changed: false };
	const settings = fromData(data);
	return { settings, changed: JSON.stringify(toData(settings)) !== JSON.stringify(data) };
}