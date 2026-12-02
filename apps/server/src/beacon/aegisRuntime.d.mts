import type { Child } from "./BeaconPlatform.ts";
import type { Credentials } from "./protocol.mjs";
export class RuntimeSetupError extends Error {
  readonly stage:
    | "provision"
    | "launch"
    | "health"
    | "catalog"
    | "managed-home"
    | "spawn"
    | "exit"
    | "timeout"
    | "output"
    | "aborted";
}
export function launch(
  cluster: string,
  credentials: Credentials,
  binary: string,
  stateDir: string,
): Promise<Child>;
