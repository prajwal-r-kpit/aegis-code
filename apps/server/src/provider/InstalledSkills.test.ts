import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as InstalledSkills from "./InstalledSkills.ts";

const activeId = ProviderInstanceId.make("active");
const otherId = ProviderInstanceId.make("other");
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReadonlyArray<ServerProviderSkill>,
  cwd?: string,
): ServerProvider =>
  ({
    instanceId,
    skills,
    ...(cwd ? { workspaceSnapshots: [{ cwd, skills }] } : {}),
  }) as unknown as ServerProvider;

it.layer(NodeServices.layer)("InstalledSkills", (it) => {
  it.effect(
    "discovers standard homes without CLIs, selects only mentions and gives project names precedence",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const cwd = path.join(home, "project");
        for (const root of [".agents", ".claude", ".codex", ".cursor"]) {
          const directory = path.join(home, root, "skills", root.slice(1));
          yield* fs.makeDirectory(directory, { recursive: true });
          yield* fs.writeFileString(path.join(directory, "SKILL.md"), `# ${root} instructions`);
        }
        const projectSkill = path.join(cwd, ".agents", "skills", "agents");
        yield* fs.makeDirectory(projectSkill, { recursive: true });
        yield* fs.writeFileString(path.join(projectSkill, "SKILL.md"), "# Project wins");
        const restricted = path.join(home, ".claude", "skills", "hidden");
        yield* fs.makeDirectory(restricted, { recursive: true });
        yield* fs.writeFileString(
          path.join(restricted, "SKILL.md"),
          "---\nuser-invocable: no\n---\n# Hidden",
        );
        const skills = yield* Effect.service(InstalledSkills.InstalledSkills).pipe(
          Effect.provide(InstalledSkills.layer),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        const providers = [provider(activeId, [])];
        assert.deepEqual(
          (yield* skills.catalog(providers, activeId, null)).map((skill) => skill.name),
          ["agents", "claude", "hidden", "codex", "cursor"],
        );
        const text = yield* skills.expand(
          "Use $agents and €cursor $agents $hidden $10",
          providers,
          activeId,
          cwd,
        );
        assert.include(text, "# Project wins");
        assert.include(text, "# .cursor instructions");
        assert.notInclude(text, "# .claude instructions");
        assert.notInclude(text, "# Hidden");
        assert.equal(text.split("# Project wins").length, 2);
        assert.equal(
          yield* skills.expand("ordinary work", providers, activeId, cwd),
          "ordinary work",
        );
      }),
  );
  it.effect("preserves native and restricted names and never leaks another workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(home, "workspace");
      const file = path.join(home, "shared.md");
      yield* fs.writeFileString(file, "# Shared snapshot instructions");
      const skill = (
        name: string,
        extra: Partial<ServerProviderSkill> = {},
      ): ServerProviderSkill => ({ name, path: file, enabled: true, ...extra });
      const providers = [
        provider(
          activeId,
          [
            skill("native"),
            skill("disabled", { enabled: false }),
            skill("agent", { userInvocable: false }),
          ],
          cwd,
        ),
        provider(
          otherId,
          [
            skill("native"),
            skill("disabled"),
            skill("agent"),
            skill("portable", { userInvocationOnly: true }),
          ],
          cwd,
        ),
        provider(
          ProviderInstanceId.make("foreign"),
          [skill("foreign", { scope: "project" })],
          "/different-workspace",
        ),
      ];
      const skills = yield* Effect.service(InstalledSkills.InstalledSkills).pipe(
        Effect.provide(InstalledSkills.layer),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );
      const text = "$native $disabled $agent $portable $foreign";
      const expanded = yield* skills.expand(text, providers, activeId, cwd);
      assert.include(expanded, "selected the skill portable");
      assert.notInclude(expanded, "selected the skill native");
      assert.notInclude(expanded, "selected the skill disabled");
      assert.notInclude(expanded, "selected the skill agent");
      assert.notInclude(expanded, "selected the skill foreign");
      assert.notInclude(
        (yield* skills.catalog(providers, activeId, null)).map((s) => s.name),
        "foreign",
      );
      assert.equal(providers[0]?.skills.length, 3);
    }),
  );
});
