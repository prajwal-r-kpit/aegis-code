import { describe, expect, it } from "vite-plus/test";
import { AegisTransportError, makeAegisProtocol } from "./protocol.ts";
import { readSkills, selectedSkillNames, skillMentionNames } from "./skills.ts";

const nativeSkill = {
  name: "review",
  description: "Review code",
  path: "/project/.aegis/skills/review/SKILL.md",
  source: "project",
};

describe("Aegis skills", () => {
  it("detects skill mentions without mistaking ordinary currency amounts for selections", () => {
    expect(skillMentionNames("Costs €100, £50 and $100 plus $5k or a bare $.")).toEqual([]);
    expect(skillMentionNames("$review $review $other-skill")).toEqual(["review", "other-skill"]);
    expect(skillMentionNames("embedded$review $review.txt `$review`")).toEqual([]);
  });
  it("uses authenticated workspace discovery and normalizes user-only skills", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      return Response.json({
        skills: [nativeSkill, { ...nativeSkill, name: "personal", source: "global" }],
        warnings: ["invalid skill"],
      });
    };
    const catalog = await readSkills(
      makeAegisProtocol("http://localhost/", "synthetic", fetcher),
      "/project with spaces",
    );
    expect(requests).toEqual([
      {
        url: "http://localhost/skills?directory=%2Fproject%20with%20spaces",
        authorization: "Bearer synthetic",
      },
    ]);
    expect(
      catalog?.skills.map((skill) => ({
        name: skill.name,
        scope: skill.scope,
        userInvocationOnly: skill.userInvocationOnly,
        userInvocable: skill.userInvocable,
      })),
    ).toEqual([
      { name: "review", scope: "project", userInvocationOnly: true, userInvocable: true },
      { name: "personal", scope: "user", userInvocationOnly: true, userInvocable: true },
    ]);
    expect(catalog?.warnings).toEqual(["invalid skill"]);
    expect(
      selectedSkillNames("$review $unknown $personal $review $100", catalog?.skills ?? []),
    ).toEqual(["review", "personal"]);
  });

  it("supports older CLI versions only on a missing endpoint", async () => {
    const missing: typeof fetch = async () => new Response(null, { status: 404 });
    expect(
      await readSkills(makeAegisProtocol("http://localhost/", "synthetic", missing)),
    ).toBeUndefined();
    for (const status of [401, 500]) {
      const failed: typeof fetch = async () => new Response(null, { status });
      await expect(
        readSkills(makeAegisProtocol("http://localhost/", "synthetic", failed)),
      ).rejects.toBeInstanceOf(AegisTransportError);
    }
  });

  it("rejects malformed and duplicate catalogs", async () => {
    for (const skills of [[{ ...nativeSkill, name: "../review" }], [nativeSkill, nativeSkill]]) {
      const fetcher: typeof fetch = async () => Response.json({ skills, warnings: [] });
      await expect(
        readSkills(makeAegisProtocol("http://localhost/", "synthetic", fetcher)),
      ).rejects.toBeInstanceOf(AegisTransportError);
    }
  });
});
