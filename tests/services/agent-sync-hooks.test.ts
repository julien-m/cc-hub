import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { linkHook, repairHooks, runHooks, statusHooks, unlinkHook } from "../../src/services/agent-sync-hooks.ts";

// @spec FR-007: Isolated hook filesystem tests - .specs/features/006-agent-sync-hooks/spec.md#fr-007
const tempDirs: string[] = [];

const tempWorkspace = (): { projectDir: string; homeDir: string } => {
	const root = mkdtempSync(join(tmpdir(), "cc-hub-agent-sync-hooks-"));
	tempDirs.push(root);
	return { projectDir: join(root, "project"), homeDir: join(root, "home") };
};

const mkdirp = (path: string): void => {
	mkdirSync(path, { recursive: true });
};

const readJson = (path: string): Record<string, unknown> =>
	JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;

const writeJson = (path: string, value: unknown): void => {
	mkdirp(join(path, ".."));
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

const writeHook = (projectDir: string, name = "workflow-router"): string => {
	const hookDir = join(projectDir, "projects", "core", "kit", "hooks", name);
	mkdirp(hookDir);
	writeFileSync(
		join(hookDir, "session-start.sh"),
		[
			"#!/bin/sh",
			'printf \'%s\\n\' \'{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"ok"}}\'',
			"",
		].join("\n"),
	);
	return hookDir;
};

const seedProviderConfigs = (homeDir: string): void => {
	writeJson(join(homeDir, ".claude", "settings.json"), {
		hooks: {
			PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "existing-pre" }] }],
			Stop: [{ matcher: "", hooks: [{ type: "command", command: "existing-stop" }] }],
		},
	});
	writeJson(join(homeDir, ".codex", "hooks.json"), {
		hooks: {
			PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "existing-codex-pre" }] }],
			Stop: [{ matcher: "", hooks: [{ type: "command", command: "existing-codex-stop" }] }],
			SessionStart: [],
		},
	});
};

interface HookConfigEntry {
	readonly hooks: ReadonlyArray<{ readonly command?: string }>;
}

const hookCommands = (config: Record<string, unknown>, event: string): readonly string[] => {
	const hooks = config.hooks as Readonly<Record<string, readonly HookConfigEntry[]>>;
	const entries = hooks[event] ?? [];
	return entries.flatMap((entry) =>
		entry.hooks.map((hook) => hook.command).filter((command): command is string => Boolean(command)),
	);
};

const sessionStartCommands = (config: Record<string, unknown>): readonly string[] =>
	hookCommands(config, "SessionStart");

interface HookDeclaration {
	readonly event: string;
	readonly target: "auto" | "codex" | "claude-code";
	readonly command: string;
}

const writeManifest = (directory: string, hooks: readonly HookDeclaration[]): void => {
	const declarations = hooks.flatMap(({ event, target, command }) => [
		`  - event: ${event}`,
		`    target: ${target}`,
		`    command: ${command}`,
	]);
	writeFileSync(
		join(directory, "manifest.yaml"),
		["artifact_type: hook", `name: ${basename(directory)}`, "version: 1", "hooks:", ...declarations, ""].join("\n"),
	);
};

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("agent-sync hooks service", () => {
	it("links a SessionStart hook to Claude and Codex without overwriting existing hooks", () => {
		const { projectDir, homeDir } = tempWorkspace();
		mkdirp(projectDir);
		mkdirp(homeDir);
		seedProviderConfigs(homeDir);
		const source = writeHook(projectDir);

		const entries = linkHook(source, { projectDir, homeDir, scope: "project", targets: "all" });
		const repeated = linkHook(source, { projectDir, homeDir, scope: "project", targets: "all", force: true });

		expect(entries.map((entry) => `${entry.provider}:${entry.status}`).sort()).toEqual(["claude:OK", "codex:OK"]);
		expect(repeated.map((entry) => `${entry.provider}:${entry.status}`).sort()).toEqual(["claude:OK", "codex:OK"]);
		expect(readlinkSync(join(projectDir, ".agent-sync", "hooks", "workflow-router"))).toBe(source);

		const claude = readJson(join(homeDir, ".claude", "settings.json"));
		const codex = readJson(join(homeDir, ".codex", "hooks.json"));
		expect(JSON.stringify(claude)).toContain("existing-pre");
		expect(JSON.stringify(claude)).toContain("existing-stop");
		expect(JSON.stringify(codex)).toContain("existing-codex-pre");
		expect(JSON.stringify(codex)).toContain("existing-codex-stop");
		expect(sessionStartCommands(claude)).toHaveLength(1);
		expect(sessionStartCommands(codex)).toHaveLength(1);

		const output = execFileSync(
			"bash",
			[join(projectDir, ".agent-sync", "hooks", "workflow-router", "session-start.sh")],
			{
				encoding: "utf-8",
			},
		);
		expect(JSON.parse(output)).toMatchObject({
			hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "ok" },
		});
	});

	it("reports missing config entries and repairs them idempotently", () => {
		const { projectDir, homeDir } = tempWorkspace();
		mkdirp(projectDir);
		mkdirp(homeDir);
		const source = writeHook(projectDir);
		linkHook(source, { projectDir, homeDir, scope: "project", targets: "all" });
		writeJson(join(homeDir, ".codex", "hooks.json"), { hooks: { SessionStart: [] } });

		const before = statusHooks({ projectDir, homeDir, scope: "project", targets: "all" });
		const repaired = repairHooks({ projectDir, homeDir, scope: "project", targets: "all" });
		const after = statusHooks({ projectDir, homeDir, scope: "project", targets: "all" });

		expect(before.map((entry) => `${entry.provider}:${entry.status}`).sort()).toEqual(["claude:OK", "codex:MISSING"]);
		expect(repaired.map((entry) => `${entry.provider}:${entry.status}`).sort()).toEqual(["claude:OK", "codex:OK"]);
		expect(after.every((entry) => entry.status === "OK")).toBe(true);
		expect(sessionStartCommands(readJson(join(homeDir, ".codex", "hooks.json")))).toHaveLength(1);
	});

	it("reports broken hooks when the canonical script target disappears", () => {
		const { projectDir, homeDir } = tempWorkspace();
		mkdirp(projectDir);
		mkdirp(homeDir);
		const source = writeHook(projectDir);
		linkHook(source, { projectDir, homeDir, scope: "project", targets: "claude" });
		rmSync(source, { recursive: true, force: true });

		const entries = statusHooks({ projectDir, homeDir, scope: "project", targets: "claude" });

		expect(entries[0]).toMatchObject({ provider: "claude", status: "BROKEN" });
	});

	it("unlinks only the managed SessionStart command and keeps other commands", () => {
		const { projectDir, homeDir } = tempWorkspace();
		mkdirp(projectDir);
		mkdirp(homeDir);
		const source = writeHook(projectDir);
		linkHook(source, { projectDir, homeDir, scope: "project", targets: "claude" });
		const configPath = join(homeDir, ".claude", "settings.json");
		const config = readJson(configPath);
		((config.hooks as Record<string, unknown>).SessionStart as unknown[]).push({
			matcher: "",
			hooks: [{ type: "command", command: "other-session-start" }],
		});
		writeJson(configPath, config);

		const removed = unlinkHook("workflow-router", { projectDir, homeDir, scope: "project", targets: "claude" });
		const commands = sessionStartCommands(readJson(configPath));

		expect(removed).toEqual([configPath]);
		expect(commands).toEqual(["other-session-start"]);
	});

	it("syncs every canonical hook through aggregate hook sync", () => {
		const { projectDir, homeDir } = tempWorkspace();
		mkdirp(projectDir);
		mkdirp(homeDir);
		const source = writeHook(projectDir);
		linkHook(source, { projectDir, homeDir, scope: "project", targets: "claude" });
		writeJson(join(homeDir, ".claude", "settings.json"), { hooks: { SessionStart: [] } });

		const entries = runHooks({ projectDir, homeDir, scope: "project", targets: "all" });

		expect(entries.map((entry) => `${entry.provider}:${entry.status}`).sort()).toEqual(["claude:OK", "codex:OK"]);
	});

	// @spec FR-008: Restore provider-specific compaction hooks - .specs/features/006-agent-sync-hooks/spec.md#fr-008
	it("restores Codex compaction hooks idempotently and unlinks only managed commands", () => {
		const { projectDir, homeDir } = tempWorkspace();
		const options = { projectDir, homeDir, scope: "project", targets: "all" } as const;
		const name = "context-relay";
		const source = join(projectDir, "projects", "core", "kit", "hooks", name);
		const codexConfigPath = join(homeDir, ".codex", "hooks.json");
		const claudeConfigPath = join(homeDir, ".claude", "settings.json");
		const preCompact = { event: "PreCompact", target: "codex", command: "before-compact.sh" } as const;
		const postCompact = { event: "PostCompact", target: "codex", command: "after-compact.sh" } as const;
		const existingPreCompact = {
			matcher: "manual",
			hooks: [{ type: "command", command: "keep-existing-compact", timeout: 4 }],
		};
		const initialCodexConfig = { hooks: { PreCompact: [existingPreCompact], PostCompact: [] } };

		mkdirp(source);
		for (const { command } of [preCompact, postCompact]) writeFileSync(join(source, command), "#!/bin/sh\n");
		writeManifest(source, [preCompact, postCompact]);
		seedProviderConfigs(homeDir);
		const initialClaudeConfig = readFileSync(claudeConfigPath, "utf-8");
		writeJson(codexConfigPath, initialCodexConfig);

		const canonicalPath = join(projectDir, ".agent-sync", "hooks", name);
		const installed = linkHook(source, options);
		expect(installed).toEqual([
			expect.objectContaining({ provider: "codex", status: "OK", targetPath: join(canonicalPath, preCompact.command) }),
			expect.objectContaining({
				provider: "codex",
				status: "OK",
				targetPath: join(canonicalPath, postCompact.command),
			}),
		]);
		const installedCodexConfig = readFileSync(codexConfigPath, "utf-8");
		const installedConfig = readJson(codexConfigPath);
		const installedHooks = installedConfig.hooks as Readonly<Record<string, readonly HookConfigEntry[]>>;
		const preCompactCommands = hookCommands(installedConfig, preCompact.event);
		expect(preCompactCommands).toEqual([
			existingPreCompact.hooks[0].command,
			`bash '${join(canonicalPath, preCompact.command)}'`,
		]);
		expect(hookCommands(installedConfig, postCompact.event)).toEqual([
			`bash '${join(canonicalPath, postCompact.command)}'`,
		]);
		expect(hookCommands(installedConfig, "SessionStart")).toEqual([]);

		writeJson(codexConfigPath, { hooks: { ...installedHooks, PostCompact: [] } });
		expect(statusHooks(options).map(({ status }) => status)).toEqual(["OK", "MISSING"]);
		expect(repairHooks(options).map(({ status }) => status)).toEqual(["OK", "OK"]);
		expect(runHooks(options).map(({ status }) => status)).toEqual(["OK", "OK"]);
		expect(readFileSync(codexConfigPath, "utf-8")).toBe(installedCodexConfig);

		expect(unlinkHook(name, options)).toEqual([codexConfigPath]);
		expect(readJson(codexConfigPath)).toEqual(initialCodexConfig);
		expect(readFileSync(claudeConfigPath, "utf-8")).toBe(initialClaudeConfig);
	});

	it("keeps the existing shared SessionStart dispatcher after a manifest is added", () => {
		const { projectDir, homeDir } = tempWorkspace();
		const options = { projectDir, homeDir, scope: "project", targets: "all" } as const;
		const source = writeHook(projectDir);
		linkHook(source, options);
		const providerConfigPaths = [join(homeDir, ".claude", "settings.json"), join(homeDir, ".codex", "hooks.json")];
		const initialConfigs = providerConfigPaths.map((path) => readFileSync(path, "utf-8"));

		writeFileSync(join(source, "claude.sh"), "#!/bin/sh\n");
		writeFileSync(join(source, "codex.sh"), "#!/bin/sh\n");
		writeManifest(source, [
			{ event: "SessionStart", target: "auto", command: "session-start.sh" },
			{ event: "SessionStart", target: "claude-code", command: "claude.sh" },
			{ event: "SessionStart", target: "codex", command: "codex.sh" },
		]);

		expect(runHooks(options).map(({ status }) => status)).toEqual(["OK", "OK"]);
		expect(providerConfigPaths.map((path) => readFileSync(path, "utf-8"))).toEqual(initialConfigs);
	});

	it("rejects a manifest command outside its package before writing provider configs", () => {
		const { projectDir, homeDir } = tempWorkspace();
		const options = { projectDir, homeDir, scope: "project", targets: "all" } as const;
		const source = writeHook(projectDir, "context-relay");
		const codexConfigPath = join(homeDir, ".codex", "hooks.json");
		seedProviderConfigs(homeDir);
		const initialCodexConfig = readFileSync(codexConfigPath, "utf-8");
		writeManifest(source, [{ event: "PreCompact", target: "codex", command: "../outside.sh" }]);

		expect(() => linkHook(source, options)).toThrow("Hook manifest commands must name scripts inside their package");
		expect(readFileSync(codexConfigPath, "utf-8")).toBe(initialCodexConfig);
	});
	it("removes a stale canonical package without restoring its compaction commands", () => {
		const { projectDir, homeDir } = tempWorkspace();
		const source = join(projectDir, "relay");
		mkdirp(source);
		writeFileSync(join(source, "compact.sh"), "#!/bin/bash\n");
		writeFileSync(
			join(source, "manifest.yaml"),
			["hooks:", "  - event: PostCompact", "    target: codex", "    command: compact.sh"].join("\n"),
		);
		const options = { projectDir, homeDir, scope: "project" as const };
		const configPath = join(homeDir, ".codex", "hooks.json");
		const existing = { matcher: "", hooks: [{ type: "command", command: "unrelated" }] };
		writeJson(configPath, { hooks: { PostCompact: [existing] } });
		linkHook(source, options);
		rmSync(source, { recursive: true });

		expect(unlinkHook("relay", { ...options, removeCanonical: true })).toEqual([configPath]);
		expect(runHooks(options)).toEqual([]);
		expect(readJson(configPath)).toEqual({ hooks: { PostCompact: [existing] } });
		expect(() => unlinkHook("../relay", { ...options, removeCanonical: true })).toThrow("single path component");
	});
});
