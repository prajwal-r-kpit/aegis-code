import type { Login, Child } from "./BeaconPlatform.ts";
import type { Model } from "./protocol.mjs";
export function login(): Promise<Login>;
export function launch(model: Model, binary: string, stateDir: string): Promise<Child>;
