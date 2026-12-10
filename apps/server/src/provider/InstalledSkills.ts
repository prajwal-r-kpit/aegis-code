import type { ProviderInstanceId, ServerProvider, ServerProviderSkill } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { parse } from "yaml";

const roots = [".agents", ".claude", ".codex", ".cursor"];
const invocable = (skill: ServerProviderSkill) => skill.enabled && skill.userInvocable !== false;
const scoped = (skill: ServerProviderSkill) =>
  ["project", "local", "workspace", "repo"].includes(skill.scope?.toLowerCase() ?? "");
const isFalse = (value: unknown) =>
  value === false ||
  value === 0 ||
  (typeof value === "string" && /^(false|no|off|n)$/i.test(value));

const parseMetadata = (header: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = parse(header);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

export class InstalledSkills extends Context.Service<
  InstalledSkills,
  {
    readonly catalog: (
      providers: ReadonlyArray<ServerProvider>,
      instanceId: ProviderInstanceId,
      cwd: string | null,
    ) => Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
    readonly expand: (
      text: string,
      providers: ReadonlyArray<ServerProvider>,
      instanceId: ProviderInstanceId,
      cwd: string | null,
    ) => Effect.Effect<string>;
  }
>()("t3/provider/InstalledSkills") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const scan = Effect.fn("InstalledSkills.scan")(function* (cwd: string | null) {
    const skills: Array<ServerProviderSkill> = [];
    let remainingEntries = 2_000;
    let remainingBytes = 8_000_000n;
    for (const base of cwd ? [cwd, home] : [home]) {
      for (const root of roots) {
        const directory = path.join(base, root, "skills");
        const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
        for (const entry of entries.toSorted()) {
          if (remainingEntries-- <= 0 || remainingBytes <= 0n) return skills;
          const file = path.join(directory, entry, "SKILL.md");
          const info = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => undefined));
          if (!info || info.type !== "File" || info.size > 1_000_000n || info.size > remainingBytes)
            continue;
          remainingBytes -= info.size;
          const contents = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
          if (!contents) continue;
          let metadata: Record<string, unknown> = {};
          const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(contents);
          if (header) {
            const parsed = parseMetadata(header[1] ?? "");
            if (!parsed) continue;
            metadata = parsed;
          }
          const name = typeof metadata.name === "string" ? metadata.name.trim() : entry;
          if (!/^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(name)) continue;
          const description =
            typeof metadata.description === "string" ? metadata.description.trim() : "";
          skills.push({
            name,
            path: file,
            scope: base === home ? "user" : "project",
            enabled: !isFalse(metadata.enabled),
            ...(description ? { description } : {}),
            ...(isFalse(metadata["user-invocable"]) ? { userInvocable: false } : {}),
            ...(metadata["disable-model-invocation"] === true ? { userInvocationOnly: true } : {}),
          });
        }
      }
    }
    return skills;
  });
  const scans = yield* Cache.make({ capacity: 32, timeToLive: "5 seconds", lookup: scan });
  const nativeSkills = (provider: ServerProvider | undefined, cwd: string | null) =>
    (cwd
      ? provider?.workspaceSnapshots?.find(
          (snapshot) => path.resolve(snapshot.cwd) === path.resolve(cwd),
        )?.skills
      : undefined) ??
    provider?.skills.filter((skill) => !scoped(skill)) ??
    [];
  const catalog = Effect.fn("InstalledSkills.catalog")(function* (
    providers: ReadonlyArray<ServerProvider>,
    instanceId: ProviderInstanceId,
    cwd: string | null,
  ) {
    const active = providers.find((provider) => provider.instanceId === instanceId);
    const projectRoots = providers.flatMap(
      (provider) => provider.workspaceSnapshots?.map((snapshot) => snapshot.cwd) ?? [],
    );
    const globalSkills = (provider: ServerProvider) =>
      provider.skills.filter(
        (skill) =>
          !scoped(skill) &&
          !projectRoots.some((root) => {
            const relative = path.relative(root, skill.path);
            return (
              relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative)
            );
          }),
      );
    const candidates = [
      ...nativeSkills(active, cwd),
      ...providers
        .filter((provider) => provider.instanceId !== instanceId)
        .flatMap(
          (provider) =>
            (cwd
              ? provider.workspaceSnapshots?.find(
                  (snapshot) => path.resolve(snapshot.cwd) === path.resolve(cwd),
                )?.skills
              : undefined) ?? globalSkills(provider),
        ),
      ...(yield* Cache.get(scans, cwd)),
    ];
    // Restrictions and native names reserve precedence even when not offered to users.
    const unique = new Map<string, ServerProviderSkill>();
    for (const skill of candidates) if (!unique.has(skill.name)) unique.set(skill.name, skill);
    return [...unique.values()];
  });
  const expand = Effect.fn("InstalledSkills.expand")(function* (
    text: string,
    providers: ReadonlyArray<ServerProvider>,
    instanceId: ProviderInstanceId,
    cwd: string | null,
  ) {
    const names = new Set([...text.matchAll(SKILL_MENTION_PATTERN)].map((match) => match[2] ?? ""));
    if (names.size === 0) return text;
    const native = new Set(
      nativeSkills(
        providers.find((provider) => provider.instanceId === instanceId),
        cwd,
      ).map((skill) => skill.name),
    );
    if ([...names].every((name) => native.has(name))) return text;
    const selected = (yield* catalog(providers, instanceId, cwd)).filter(
      (skill) => names.has(skill.name) && !native.has(skill.name) && invocable(skill),
    );
    const instructions: Array<string> = [];
    let remainingBytes = 8_000_000n;
    for (const skill of selected) {
      const info = yield* fs.stat(skill.path).pipe(Effect.orElseSucceed(() => undefined));
      if (!info || info.type !== "File" || info.size > 1_000_000n || info.size > remainingBytes)
        continue;
      remainingBytes -= info.size;
      const contents = yield* fs.readFileString(skill.path).pipe(Effect.orElseSucceed(() => ""));
      if (contents)
        instructions.push(
          `The user explicitly selected the skill ${skill.name}. Follow its instructions below. Resolve relative resources from ${path.dirname(skill.path)}.\n\n${contents}`,
        );
    }
    return instructions.length ? `${text}\n\n${instructions.join("\n\n")}` : text;
  });
  return InstalledSkills.of({ catalog, expand });
});

export const layer = Layer.effect(InstalledSkills, make);
