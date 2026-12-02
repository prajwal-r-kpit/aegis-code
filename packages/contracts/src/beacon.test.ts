import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AuthProvidersManageScope, sessionGrantsScope } from "./auth.ts";
import {
  BeaconError,
  BeaconOperation,
  BeaconRefreshModelsInput,
  BeaconSelectModelInput,
  BeaconSignInInput,
  BeaconStatus,
} from "./beacon.ts";
import { CLIENT_GUARDED_RPC_SCOPES, clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

const decodeUnknownExitBeaconSignInInput = Schema.decodeUnknownExit(BeaconSignInInput);
const decodeUnknownExitBeaconStatus = Schema.decodeUnknownExit(BeaconStatus);
const decodeUnknownExitBeaconRefreshModelsInput =
  Schema.decodeUnknownExit(BeaconRefreshModelsInput);
const decodeUnknownExitBeaconSelectModelInput = Schema.decodeUnknownExit(BeaconSelectModelInput);
const decodeUnknownExitBeaconError = Schema.decodeUnknownExit(BeaconError);

const signedOutStatus = {
  phase: "signed-out",
  authorizationUrl: null,
  expiresAt: null,
  account: null,
  clusters: [],
  models: [],
  cluster: null,
  model: null,
  message: null,
  providerInstanceId: null,
};

const beaconMethods = [
  WS_METHODS.beaconStatus,
  WS_METHODS.beaconSignIn,
  WS_METHODS.beaconCancelSignIn,
  WS_METHODS.beaconSignOut,
  WS_METHODS.beaconRefreshModels,
  WS_METHODS.beaconSelectModel,
];

describe("Beacon contracts", () => {
  it("supports authentication before cluster discovery and model selection", () => {
    expect(Exit.isSuccess(decodeUnknownExitBeaconSignInInput({}))).toBe(true);
    expect(Exit.isSuccess(decodeUnknownExitBeaconStatus(signedOutStatus))).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUnknownExitBeaconStatus({
          ...signedOutStatus,
          phase: "signed-in",
          account: "person@example.com",
          clusters: ["cluster-a"],
          models: [{ id: "model-a", name: "Model A", toolUse: true, imageInput: false }],
          cluster: "cluster-a",
          model: "model-a",
          providerInstanceId: "beacon-instance",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(decodeUnknownExitBeaconRefreshModelsInput({ cluster: "cluster-a" })),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUnknownExitBeaconSelectModelInput({ cluster: "cluster-a", model: "model-a" }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeUnknownExitBeaconSelectModelInput({ cluster: "cluster-a" }))).toBe(
      true,
    );
  });

  it("rejects unsafe URLs and unbounded display data", () => {
    const decode = decodeUnknownExitBeaconStatus;
    for (const patch of [
      { authorizationUrl: "javascript:alert(1)" },
      { authorizationUrl: "file:///secret" },
      { account: "a".repeat(513) },
      { clusters: ["a".repeat(513)] },
      { clusters: Array.from({ length: 129 }, () => "cluster") },
      { message: "a".repeat(2_049) },
      { phase: "unknown" },
    ]) {
      expect(Exit.isFailure(decode({ ...signedOutStatus, ...patch }))).toBe(true);
    }
    expect(Exit.isFailure(decodeUnknownExitBeaconRefreshModelsInput({ cluster: " " }))).toBe(true);
  });

  it("registers every Beacon RPC with management permission", () => {
    // The server's RPC_REQUIRED_SCOPES spreads this shared map, including the status read.
    for (const method of beaconMethods) {
      expect(WsRpcGroup.requests.has(method)).toBe(true);
      expect(CLIENT_GUARDED_RPC_SCOPES[method]).toBe(AuthProvidersManageScope);
      expect(clientRpcRequiredScopes(method, {})).toEqual([AuthProvidersManageScope]);
      expect(
        sessionGrantsScope(
          { authenticated: true, permissions: ["orchestration:read"] },
          CLIENT_GUARDED_RPC_SCOPES[method],
        ),
      ).toBe(false);
      expect(
        sessionGrantsScope(
          { authenticated: true, permissions: [AuthProvidersManageScope] },
          CLIENT_GUARDED_RPC_SCOPES[method],
        ),
      ).toBe(true);
    }
  });

  it("exposes only structured operations and static safe error text", () => {
    for (const operation of BeaconOperation.literals) {
      const error = new BeaconError({ operation });
      expect(error.message).toBe("The Beacon operation could not be completed.");
      expect(Exit.isSuccess(decodeUnknownExitBeaconError(error))).toBe(true);
    }
    expect(
      Exit.isFailure(decodeUnknownExitBeaconError({ _tag: "BeaconError", operation: "raw" })),
    ).toBe(true);
  });
});
