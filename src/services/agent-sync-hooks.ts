/** Portable lifecycle hook synchronization for Claude Code and Codex. */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { type ProviderId, resolveProviders, resolveScopes, type SyncOptions, type SyncScope } from "./agent-sync.ts";

export type HookSyncStatus = "OK" | "MISSING" | "BROKEN" | "LOCAL" | "ERROR";

export interface HookSyncEntry {
	readonly kind: "hook";
	readonly name: string;
	readonly scope: Exclude<SyncScope, "all">;
	readonly provider: ProviderId;
	readonly providerPath: string;
	readonly targetPath: string;
	readonly status: HookSyncStatus;
	readonly detail?: string;
}

interface RuntimePaths {
	readonly projectDir: string;
	readonly homeDir: string;
	readonly agentSyncRoot?: string;
}

interface HookCommand {
	readonly event: HookEvent;
	readonly command: string;
	readonly scriptPath: string;
}

type JsonObject = Record<string, unknown>;
type SyncMode = "status" | "repair" | "install";

const FEATURE_SPEC = ".specs/features/006-agent-sync-hooks/spec.md";
const HOOK_EVENTS = ["SessionStart", "PreCompact", "PostCompact"] as const;
type HookEvent = (typeof HOOK_EVENTS)[number];
const MANIFEST_TARGET = { claude: "claude-code", codex: "codex" } as const;
type ManifestTarget = "auto" | (typeof MANIFEST_TARGET)[keyof typeof MANIFEST_TARGET];
const SESSION_START_CANDIDATES = ["session-start.sh", "hook.sh"] as const;

const runtimePaths = (options: SyncOptions = {}): RuntimePaths => {
	const projectDir = resolve(options.projectDir ?? process.cwd());
	return {
		projectDir,
		homeDir: resolve(options.homeDir ?? homedir()),
		agentSyncRoot: options.agentSyncRoot
			? isAbsolute(options.agentSyncRoot)
				? resolve(options.agentSyncRoot)
				: resolve(projectDir, options.agentSyncRoot)
			: undefined,
	};
};

const canonicalRoot = (scope: Exclude<SyncScope, "all">, paths: RuntimePaths): string =>
	// @spec FR-001: Canonical hook roots - .specs/features/006-agent-sync-hooks/spec.md#fr-001
	paths.agentSyncRoot ??
	(scope === "project" ? join(paths.projectDir, ".agent-sync") : join(paths.homeDir, ".agent-sync"));

const hookCanonicalPath = (name: string, scope: Exclude<SyncScope, "all">, paths: RuntimePaths): string => {
	if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
		throw new Error("Hook name must be a single path component");
	}
	return join(canonicalRoot(scope, paths), "hooks", name);
};

const ensureDirectory = (path: string): void => {
	mkdirSync(path, { recursive: true });
};

const listDirectories = (path: string): readonly string[] => {
	if (!existsSync(path)) return [];
	return readdirSync(path).filter((entry) => {
		try {
			const stat = lstatSync(join(path, entry));
			return stat.isDirectory() || stat.isSymbolicLink();
		} catch {
			return false;
		}
	});
};

const listCanonicalHookNames = (scope: Exclude<SyncScope, "all">, paths: RuntimePaths): readonly string[] =>
	listDirectories(join(canonicalRoot(scope, paths), "hooks"));

const resolveInputPath = (path: string, paths: RuntimePaths): string => {
	const resolved = isAbsolute(path) ? path : resolve(paths.projectDir, path);
	if (!existsSync(resolved)) throw new Error(`Path ${resolved} does not exist`);
	return resolved;
};

const removeIfAllowed = (path: string, force: boolean | undefined): void => {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isSymbolicLink() && !force) {
		throw new Error(`${path} already exists and is not a symlink. Re-run with --force to replace it.`);
	}
	rmSync(path, { recursive: true, force: true });
};

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const hookProviderConfig = (provider: ProviderId, paths: RuntimePaths): { readonly configPath: string } => ({
	configPath:
		provider === "claude"
			? join(paths.homeDir, ".claude", "settings.json")
			: join(paths.homeDir, ".codex", "hooks.json"),
});

const readJsonConfig = (configPath: string): JsonObject => {
	if (!existsSync(configPath)) return {};
	const content = readFileSync(configPath, "utf-8").trim();
	if (!content) return {};
	const parsed = JSON.parse(content) as unknown;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`${configPath} must contain a JSON object`);
	}
	return parsed as JsonObject;
};

const writeJsonConfig = (configPath: string, config: JsonObject): void => {
	ensureDirectory(dirname(configPath));
	writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
};

const hookEvents = (config: JsonObject): JsonObject => {
	const current = config.hooks;
	if (typeof current === "object" && current !== null && !Array.isArray(current)) return current as JsonObject;
	if (current !== undefined) throw new Error("Provider hooks must be an object");
	const hooks: JsonObject = {};
	config.hooks = hooks;
	return hooks;
};

const eventEntries = (config: JsonObject, event: HookEvent): unknown[] => {
	const hooks = hookEvents(config);
	const current = hooks[event];
	if (Array.isArray(current)) return current;
	if (current !== undefined) throw new Error(`Provider ${event} hooks must be an array`);
	const entries: unknown[] = [];
	hooks[event] = entries;
	return entries;
};

const commandInEntry = (entry: unknown, command: string): boolean => {
	if (typeof entry !== "object" || entry === null) return false;
	const hooks = (entry as { hooks?: unknown }).hooks;
	if (!Array.isArray(hooks)) return false;
	return hooks.some((hook) => {
		if (typeof hook !== "object" || hook === null) return false;
		const candidate = hook as { type?: unknown; command?: unknown };
		return candidate.type === "command" && candidate.command === command;
	});
};

const hasHookCommand = (config: JsonObject, { event, command }: HookCommand): boolean => {
	const hooks = config.hooks;
	if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return false;
	const entries = (hooks as JsonObject)[event];
	return Array.isArray(entries) && entries.some((entry) => commandInEntry(entry, command));
};

const removeHookCommands = (config: JsonObject, event: HookEvent, matches: (command: string) => boolean): boolean => {
	const hooks = config.hooks;
	if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return false;
	const entries = (hooks as JsonObject)[event];
	if (!Array.isArray(entries)) return false;
	let changed = false;
	const next = entries.flatMap((entry: unknown) => {
		if (typeof entry !== "object" || entry === null) return [entry];
		const hookList = (entry as { hooks?: unknown }).hooks;
		if (!Array.isArray(hookList)) return [entry];
		const keep = hookList.filter((item: unknown) => {
			if (typeof item !== "object" || item === null) return true;
			const candidate = item as { type?: unknown; command?: unknown };
			return candidate.type !== "command" || typeof candidate.command !== "string" || !matches(candidate.command);
		});
		if (keep.length === hookList.length) return [entry];
		changed = true;
		return keep.length ? [{ ...entry, hooks: keep }] : [];
	});
	if (changed) (hooks as JsonObject)[event] = next;
	return changed;
};

const appendHookCommand = (config: JsonObject, hook: HookCommand): boolean => {
	if (hasHookCommand(config, hook)) return false;
	eventEntries(config, hook.event).push({
		matcher: "",
		hooks: [{ type: "command", command: hook.command, timeout: 10 }],
	});
	return true;
};

const resolveHookScript = (canonicalPath: string, name: string): string => {
	const candidates = [...SESSION_START_CANDIDATES, `${name}.sh`];
	for (const candidate of candidates) {
		const scriptPath = join(canonicalPath, candidate);
		if (existsSync(scriptPath)) return scriptPath;
	}
	return join(canonicalPath, SESSION_START_CANDIDATES[0]);
};

const hookCommand = (event: HookEvent, scriptPath: string): HookCommand => ({
	event,
	command: `bash ${shellQuote(scriptPath)}`,
	scriptPath,
});

const isHookEvent = (event: unknown): event is HookEvent =>
	HOOK_EVENTS.some((supportedEvent) => supportedEvent === event);

const isOutside = (root: string, candidate: string): boolean => {
	const path = relative(root, candidate);
	return !path || path === ".." || path.startsWith("../") || isAbsolute(path);
};

const ownsCommand = (canonicalPath: string, command: string): boolean => {
	if (!command.startsWith("bash '") || !command.endsWith("'")) return false;
	const path = command.slice("bash '".length, -1).replaceAll("'\\''", "'");
	return (
		isAbsolute(path) &&
		resolve(path) === path &&
		!isOutside(canonicalPath, path) &&
		command === `bash ${shellQuote(path)}`
	);
};

const manifestScript = (root: string, command: string): string => {
	const path = resolve(root, command);
	if (
		isAbsolute(command) ||
		isOutside(root, path) ||
		(existsSync(path) && isOutside(realpathSync(root), realpathSync(path)))
	) {
		throw new Error("Hook manifest commands must name scripts inside their package");
	}
	return path;
};

const expectedHookCommands = (canonicalPath: string, name: string, provider: ProviderId): HookCommand[] => {
	// @spec FR-002: Publish SessionStart shell command - .specs/features/006-agent-sync-hooks/spec.md#fr-002
	const legacy = hookCommand("SessionStart", resolveHookScript(canonicalPath, name));
	const manifest = join(canonicalPath, "manifest.yaml");
	if (!existsSync(manifest)) return [legacy];
	// @spec FR-008: Resolve compact events by provider - .specs/features/006-agent-sync-hooks/spec.md#fr-008
	const parsed = Bun.YAML.parse(readFileSync(manifest, "utf-8")) as { hooks?: unknown } | null;
	if (!Array.isArray(parsed?.hooks) || !parsed.hooks.length) throw new Error(`${manifest} must declare hooks`);

	const commands = new Map<string, HookCommand>();
	for (const item of parsed.hooks as unknown[]) {
		if (typeof item !== "object" || item === null) throw new Error(`Invalid hook declaration in ${manifest}`);
		const { event, target, command } = item as Record<string, unknown>;
		if (
			!isHookEvent(event) ||
			(target !== "auto" && target !== "claude-code" && target !== "codex") ||
			typeof command !== "string" ||
			!command.trim()
		) {
			throw new Error(`Invalid event, target or command in ${manifest}`);
		}
		const key = `${event}:${target satisfies ManifestTarget}`;
		if (commands.has(key)) throw new Error(`Duplicate ${event} declaration for ${target} in ${manifest}`);
		commands.set(key, hookCommand(event, manifestScript(canonicalPath, command)));
	}

	return HOOK_EVENTS.flatMap((event) => {
		const shared = commands.get(`${event}:auto`);
		const specific = commands.get(`${event}:${MANIFEST_TARGET[provider]}`);
		// Keep the command already installed for shared SessionStart dispatcher packages.
		const hook = event === "SessionStart" && shared?.scriptPath === legacy.scriptPath ? shared : (specific ?? shared);
		return hook ? [hook] : [];
	});
};

const pointsTo = (link: string, target: string): boolean =>
	lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
	resolve(dirname(link), readlinkSync(link)) === target;

const ensureCanonicalHook = (
	pathOrName: string,
	scope: Exclude<SyncScope, "all">,
	options: SyncOptions,
): { name: string; canonicalPath: string } => {
	const paths = runtimePaths(options);
	const resolved =
		pathOrName.includes("/") || pathOrName.startsWith(".") ? resolveInputPath(pathOrName, paths) : undefined;
	if (!resolved) {
		const canonicalPath = hookCanonicalPath(pathOrName, scope, paths);
		if (!existsSync(canonicalPath)) throw new Error(`hook "${pathOrName}" not found at ${canonicalPath}`);
		return { name: pathOrName, canonicalPath };
	}
	const stat = statSync(resolved);
	const name = options.name ?? (stat.isDirectory() ? basename(resolved) : basename(resolved, extname(resolved)));
	const canonicalPath = hookCanonicalPath(name, scope, paths);
	if (stat.isDirectory()) {
		if (existsSync(join(resolved, "manifest.yaml"))) {
			for (const provider of resolveProviders(options.targets ?? "all")) {
				for (const hook of expectedHookCommands(resolved, name, provider.id)) {
					if (!existsSync(hook.scriptPath) || !statSync(hook.scriptPath).isFile()) {
						throw new Error(`${hook.event} script missing: ${hook.scriptPath}`);
					}
				}
			}
		}
		if (resolved !== canonicalPath && !pointsTo(canonicalPath, resolved)) {
			removeIfAllowed(canonicalPath, options.force);
			ensureDirectory(dirname(canonicalPath));
			symlinkSync(resolved, canonicalPath);
		}
		return { name, canonicalPath };
	}
	removeIfAllowed(canonicalPath, options.force);
	ensureDirectory(canonicalPath);
	symlinkSync(resolved, join(canonicalPath, basename(resolved)));
	return { name, canonicalPath };
};

const providerHookEntries = (
	name: string,
	scope: Exclude<SyncScope, "all">,
	provider: ProviderId,
	paths: RuntimePaths,
	mode: SyncMode,
): HookSyncEntry[] => {
	const canonicalPath = hookCanonicalPath(name, scope, paths);
	const { configPath } = hookProviderConfig(provider, paths);
	const shared = { kind: "hook", name, scope, provider, providerPath: configPath } as const;
	try {
		const hooks = expectedHookCommands(canonicalPath, name, provider);
		if (!hooks.length) return [];
		const config = readJsonConfig(configPath);
		let changed = false;
		const entries = hooks.map((hook): HookSyncEntry => {
			const base = { ...shared, targetPath: hook.scriptPath };
			const scriptExists = existsSync(hook.scriptPath) && statSync(hook.scriptPath).isFile();
			// @spec FR-003: Merge provider hook config - .specs/features/006-agent-sync-hooks/spec.md#fr-003
			if (mode !== "status" && scriptExists && appendHookCommand(config, hook)) changed = true;
			const configured = hasHookCommand(config, hook);
			if (!scriptExists) {
				return {
					...base,
					status: configured || mode === "install" ? "BROKEN" : "MISSING",
					detail: `${hook.event} script missing`,
				};
			}
			return configured
				? { ...base, status: "OK", detail: `${hook.event}: ${hook.command}` }
				: { ...base, status: "MISSING", detail: `${hook.event} command missing` };
		});
		if (changed) writeJsonConfig(configPath, config);
		return entries;
	} catch (error) {
		if (mode === "install") throw error;
		return [
			{
				...shared,
				targetPath: canonicalPath,
				status: "ERROR",
				detail: error instanceof Error ? error.message : String(error),
			},
		];
	}
};

/**
 * Link a hook source into canonical storage and provider lifecycle hook configs.
 * @param pathOrName Source hook directory/file path or canonical hook name.
 * @param options Sync options controlling canonical scope and provider targets.
 * @returns Provider hook status entries after linking.
 */
export const linkHook = (pathOrName: string, options: SyncOptions = {}): readonly HookSyncEntry[] => {
	const paths = runtimePaths(options);
	const entries: HookSyncEntry[] = [];
	for (const scope of resolveScopes(options.scope ?? "global")) {
		const { name } = ensureCanonicalHook(pathOrName, scope, options);
		for (const provider of resolveProviders(options.targets ?? "all")) {
			entries.push(...providerHookEntries(name, scope, provider.id, paths, "install"));
		}
	}
	return entries;
};

/**
 * List canonical hook names for the requested scope.
 * @param options Scope and filesystem root options.
 * @returns Canonical hook names.
 */
export const listHooks = (options: SyncOptions = {}): readonly string[] => {
	const paths = runtimePaths(options);
	const names = new Set<string>();
	for (const scope of resolveScopes(options.scope ?? "global")) {
		for (const name of listCanonicalHookNames(scope, paths)) {
			if (!options.name || name === options.name) names.add(name);
		}
	}
	return [...names].sort();
};

/**
 * Inspect canonical hooks and provider lifecycle hook config entries.
 * @param options Scope, target, and filesystem root options.
 * @returns Provider hook status entries.
 */
const syncHookEntries = (options: SyncOptions, mode: SyncMode): readonly HookSyncEntry[] => {
	// @spec FR-004: Hook status lifecycle - .specs/features/006-agent-sync-hooks/spec.md#fr-004
	const paths = runtimePaths(options);
	const entries: HookSyncEntry[] = [];
	for (const scope of resolveScopes(options.scope ?? "all")) {
		for (const name of options.name ? [options.name] : listCanonicalHookNames(scope, paths)) {
			for (const provider of resolveProviders(options.targets ?? "all")) {
				entries.push(...providerHookEntries(name, scope, provider.id, paths, mode));
			}
		}
	}
	return entries;
};

export const statusHooks = (options: SyncOptions = {}): readonly HookSyncEntry[] => syncHookEntries(options, "status");

/** Publish missing commands, or inspect only when running a dry run. */
export const repairHooks = (options: SyncOptions = {}): readonly HookSyncEntry[] =>
	syncHookEntries(options, options.dryRun ? "status" : "repair");

/** Publish all canonical hooks for the selected scopes and providers. */
export const runHooks = (options: SyncOptions = {}): readonly HookSyncEntry[] =>
	// @spec FR-005: Hooks in aggregate sync - .specs/features/006-agent-sync-hooks/spec.md#fr-005
	syncHookEntries(options, "install");

/**
 * Remove provider config entries for one managed hook.
 * @param name Canonical hook name.
 * @param options Scope and target options.
 * @returns Provider config paths changed by the unlink.
 */
export const unlinkHook = (
	name: string,
	options: SyncOptions & { readonly removeCanonical?: boolean } = {},
): readonly string[] => {
	const paths = runtimePaths(options);
	const removed: string[] = [];
	const providers = resolveProviders(options.targets ?? "all");
	if (options.removeCanonical && providers.length !== resolveProviders("all").length) {
		throw new Error("Removing a canonical hook link requires all provider targets");
	}
	for (const scope of resolveScopes(options.scope ?? "global")) {
		const canonicalPath = hookCanonicalPath(name, scope, paths);
		const canonical = lstatSync(canonicalPath, { throwIfNoEntry: false });
		if (options.removeCanonical && canonical && !canonical.isSymbolicLink()) {
			throw new Error(`Cannot unlink ${canonicalPath} because it is not a symlink`);
		}
		for (const provider of providers) {
			const configInfo = hookProviderConfig(provider.id, paths);
			const config = readJsonConfig(configInfo.configPath);
			let changed = false;
			if (options.removeCanonical) {
				for (const event of HOOK_EVENTS) {
					if (removeHookCommands(config, event, (command) => ownsCommand(canonicalPath, command))) changed = true;
				}
			} else {
				for (const hook of expectedHookCommands(canonicalPath, name, provider.id)) {
					if (removeHookCommands(config, hook.event, (command) => command === hook.command)) changed = true;
				}
			}
			if (changed) {
				writeJsonConfig(configInfo.configPath, config);
				removed.push(configInfo.configPath);
			}
		}
		if (options.removeCanonical) {
			removeIfAllowed(canonicalPath, false);
		}
	}
	return removed;
};

export const formatHookEntries = (entries: readonly HookSyncEntry[]): string => {
	if (entries.length === 0) return "No hooks found.";
	return entries
		.map((entry) => {
			const detail = entry.detail ? ` (${entry.detail})` : "";
			return `${entry.kind}\t${entry.name}\t${entry.scope}\t${entry.provider}\t${entry.status}\t${entry.providerPath} -> ${entry.targetPath}${detail}`;
		})
		.join("\n");
};

export const featureSpecPath = FEATURE_SPEC;
