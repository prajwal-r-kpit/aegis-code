import type { ManagedPolicyClient, ManagedPolicyDocument } from "@t3tools/contracts";

// Expansion requires a reviewed source change, never an environment or policy-file opt-in.
export const AEGIS_REMOTE_CLIENTS_ENABLED = false;
const LOCAL_CLIENTS = ["desktop", "local-browser"] as const;
export const AEGIS_LOCAL_ONLY_ORGANIZATION = "Aegis Code local-only baseline";

/** Intersect administrator restrictions with the capabilities approved for this build. */
export function aegisLocalOnlyPolicy(
  document: ManagedPolicyDocument | undefined,
): ManagedPolicyDocument {
  const clients = document?.limits?.clients?.filter(
    (client): client is Exclude<ManagedPolicyClient, "remote"> => client !== "remote",
  ) ?? [...LOCAL_CLIENTS];
  const [first, ...rest] = clients;
  if (first === undefined) {
    throw new Error("The Aegis Code local-only baseline cannot allow a remote-only client policy.");
  }
  return {
    ...(document ?? { schemaVersion: 1, organization: AEGIS_LOCAL_ONLY_ORGANIZATION }),
    limits: {
      ...document?.limits,
      clients: [first, ...rest],
      connect: false,
      previewTunnel: false,
    },
  };
}
