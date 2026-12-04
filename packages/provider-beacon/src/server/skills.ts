import type { ServerProviderSkill } from "@t3tools/contracts";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";
import { AegisTransportError, decode, Skills, type AegisProtocol } from "./protocol.ts";

export async function readSkills(client: AegisProtocol, directory?: string, signal?: AbortSignal) {
  try {
    const catalog = decode(
      Skills,
      await client.json(
        directory ? `/skills?directory=${encodeURIComponent(directory)}` : "/skills",
        "GET",
        undefined,
        signal,
      ),
    );
    if (new Set(catalog.skills.map((skill) => skill.name)).size !== catalog.skills.length)
      throw new AegisTransportError("protocol");
    return {
      skills: catalog.skills.map((skill): ServerProviderSkill => ({
        name: skill.name,
        description: skill.description,
        path: skill.path,
        scope: skill.source === "project" ? "project" : "user",
        enabled: true,
        userInvocable: true,
        userInvocationOnly: true,
      })),
      warnings: catalog.warnings,
    };
  } catch (error) {
    if (error instanceof AegisTransportError && error.status === 404) return undefined;
    throw error;
  }
}

export function selectedSkillNames(text: string, skills: readonly ServerProviderSkill[]) {
  return [...new Set([...matchInlineSkills(text, skills)].map((match) => match.skill.name))];
}

export function skillMentionNames(text: string) {
  const candidates = [...text.matchAll(/\p{Sc}([a-z0-9]+(?:-[a-z0-9]+)*)/gu)].map((match) => ({
    name: match[1]!,
  }));
  return [...new Set([...matchInlineSkills(text, candidates)].map((match) => match.skill.name))];
}
