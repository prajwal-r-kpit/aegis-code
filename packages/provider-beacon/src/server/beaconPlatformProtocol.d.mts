import type * as NodeHttp from "node:http";
export interface Credentials {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}
export interface Model {
  id: string;
  name: string;
  toolUse: boolean;
  imageInput: boolean;
  apiBase: string;
  key?: string;
  context?: number;
  maxTokens?: number;
}
export interface Store {
  load(): Promise<Credentials>;
  save(value: Credentials): Promise<void>;
  remove(): Promise<void>;
}
export const AUTH: string;
export const API: string;
export class BeaconError extends Error {
  constructor(message: string, status?: number);
  status?: number;
  discoveryStage?: string;
}
export function discoveryFailureMessage(error: unknown): string;
export class BeaconClient {
  constructor(options: { store: Store; fetchImpl?: typeof fetch; signal?: AbortSignal });
  account(cluster?: string): Promise<{ username: string; clusters: string[] }>;
  discover(options: { cluster: string }): Promise<{ cluster: string; models: Model[] }>;
  selected(options: { cluster: string; model: string; modelName?: string }): Promise<Model>;
}
export function callbackGate(options: {
  state: string;
  host: string;
  expiresAt: number;
  now?: () => number;
}): (request: NodeHttp.IncomingMessage) => {
  status: number;
  credentials?: Credentials;
  error?: Error;
};
export function gatewayRelay(
  model: Model,
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<{ apiBase: string; key: string; close(): Promise<void> }>;
export function openCodeConfig(model: Model): unknown;
export function requestJson(
  url: string,
  options?: RequestInit,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown>;
export function gatewayUrl(value: string, explicitOrigin?: string): string;
