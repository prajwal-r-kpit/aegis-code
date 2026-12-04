import * as Schema from "effect/Schema";

const ID = Schema.NonEmptyString;
const TokenCount = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
export const Health = Schema.Struct({
  healthy: Schema.Boolean,
  version: ID,
  pid: Schema.Number,
  directory: ID,
  model: Schema.Unknown,
});
export const NativeModel = Schema.Struct({
  id: ID,
  name: ID,
  provider: ID,
  contextWindow: TokenCount,
  maxOutputTokens: TokenCount,
  canReason: Schema.Boolean,
  variants: Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/u))),
  supportsAttachments: Schema.Boolean,
});
export const Models = Schema.Struct({
  models: Schema.Array(NativeModel),
  current: Schema.Struct({ id: ID, variant: Schema.String }),
});
export const Skills = Schema.Struct({
  skills: Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
      description: ID,
      path: ID,
      source: Schema.Literals(["project", "global"]),
    }),
  ),
  warnings: Schema.Array(Schema.String),
});
export const NativeSession = Schema.Struct({
  id: ID,
  parentID: Schema.optional(Schema.String),
  title: Schema.String,
  status: Schema.Literals(["idle", "busy"]),
  contextTokens: Schema.optional(TokenCount),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export const NativePart = Schema.Struct({
  type: ID,
  text: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  input: Schema.optional(Schema.String),
  finished: Schema.optional(Schema.Boolean),
  toolCallID: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  isError: Schema.optional(Schema.Boolean),
});
export const NativeMessage = Schema.Struct({
  id: ID,
  sessionID: ID,
  role: Schema.Literals(["user", "assistant", "tool"]),
  parts: Schema.Array(NativePart),
  finish: Schema.optional(Schema.Struct({ reason: ID, time: Schema.Number })),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export const NativeTask = Schema.Struct({
  id: ID,
  parentSessionID: ID,
  childSessionID: Schema.optional(Schema.String),
  status: Schema.Literals(["queued", "running", "completed", "failed", "canceled", "interrupted"]),
});
export const NativeTasks = Schema.Struct({ tasks: Schema.Array(NativeTask) });
export type NativeTask = typeof NativeTask.Type;
export const NativePermission = Schema.Struct({
  id: ID,
  sessionID: ID,
  tool: Schema.String,
  action: Schema.String,
  description: Schema.String,
  path: Schema.String,
  params: Schema.optional(Schema.Unknown),
});
export type NativeMessage = typeof NativeMessage.Type;
export type NativePermission = typeof NativePermission.Type;
export type NativeModel = typeof NativeModel.Type;
export type AegisEvent = { type: string; properties: unknown };

export class AegisTransportError extends Error {
  readonly code: "transport" | "protocol" | "busy" | "unauthorized" | "invalid_model" | "policy";
  readonly status: number | undefined;
  constructor(code: AegisTransportError["code"] = "transport", status?: number) {
    super(
      code === "busy"
        ? "Beacon is busy; wait for active sessions before switching models."
        : code === "unauthorized"
          ? "Beacon authentication failed."
          : code === "invalid_model"
            ? "Beacon rejected the selected model."
            : "Beacon transport failed.",
    );
    this.name = "AegisTransportError";
    this.code = code;
    this.status =
      status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : undefined;
  }
}
const MAX_FRAME = 8 * 1024 * 1024;
export function decode<S extends Schema.Top>(schema: S, value: unknown): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema as S & Schema.Codec<S["Type"], unknown>)(value);
  } catch {
    throw new AegisTransportError("protocol");
  }
}

export function makeAegisProtocol(
  serverUrl: string,
  password: string,
  fetcher: typeof fetch = fetch,
) {
  let base: URL;
  try {
    base = new URL(serverUrl);
    if (
      !password ||
      /[\r\n]/u.test(password) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash ||
      base.pathname !== "/" ||
      !["http:", "https:"].includes(base.protocol)
    )
      throw new Error();
    if (base.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
      throw new Error();
  } catch {
    throw new AegisTransportError("protocol");
  }
  const request = async (path: string, method: string, body: unknown, signal: AbortSignal) => {
    try {
      if (!path.startsWith("/") || path.startsWith("//")) throw new AegisTransportError("protocol");
      const response = await fetcher(new URL(path, base), {
        method,
        headers: {
          Authorization: `Bearer ${password}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new AegisTransportError(
          response.status === 409
            ? "busy"
            : response.status === 401 || response.status === 403
              ? "unauthorized"
              : response.status === 400
                ? "invalid_model"
                : "transport",
          response.status,
        );
      }
      return response;
    } catch (error) {
      throw error instanceof AegisTransportError ? error : new AegisTransportError();
    }
  };
  const json = async (
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const response = await request(
      path,
      method,
      body,
      signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    );
    if (response.status === 204) return undefined;
    try {
      if (!response.body) throw new Error();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > MAX_FRAME) throw new Error();
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel();
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new AegisTransportError("protocol");
    }
  };
  async function* events(signal: AbortSignal): AsyncGenerator<AegisEvent> {
    const response = await request("/event", "GET", undefined, signal);
    if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
      await response.body?.cancel();
      throw new AegisTransportError("protocol");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "",
      data: string[] = [],
      eventName = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) throw new AegisTransportError();
        buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.length + data.join("\n").length > MAX_FRAME)
          throw new AegisTransportError("protocol");
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).replace(/\r$/u, "");
          buffer = buffer.slice(end + 1);
          if (!line) {
            if (data.length) {
              let value: unknown;
              try {
                value = JSON.parse(data.join("\n"));
              } catch {
                throw new AegisTransportError("protocol");
              }
              const frame = decode(Schema.Struct({ type: ID, properties: Schema.Unknown }), value);
              if (eventName && frame.type !== eventName) throw new AegisTransportError("protocol");
              yield frame;
            }
            data = [];
            eventName = "";
          } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /u, ""));
          else if (line.startsWith("event:")) eventName = line.slice(6).trim();
        }
      }
    } catch (error) {
      throw error instanceof AegisTransportError ? error : new AegisTransportError();
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return { json, events };
}
export type AegisProtocol = ReturnType<typeof makeAegisProtocol>;
