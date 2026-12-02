export type AegisCurrentModel = { id: string; variant: string };
export type AegisModel = {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  canReason: boolean;
  variants: string[];
  supportsAttachments: boolean;
};
export type AegisSession = {
  id: string;
  parentID?: string;
  title: string;
  status: "busy" | "idle";
  messageCount: number;
  contextTokens: number;
  cost: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  createdAt: number;
  updatedAt: number;
};
// Empty string and zero fields are omitted by the Go wire encoder.
export type AegisPart =
  | { type: "text" | "reasoning"; text?: string }
  | { type: "tool_call"; id: string; name?: string; input?: string; finished: boolean }
  | {
      type: "tool_result";
      toolCallID: string;
      name?: string;
      content?: string;
      metadata?: string;
      isError: boolean;
      mimeType?: string;
      size?: number;
    }
  | { type: "image"; mimeType?: string; path?: string; size?: number }
  | { type: "image_url"; url?: string };
export type AegisMessage = {
  id: string;
  sessionID: string;
  role: "user" | "assistant" | "tool";
  model?: string;
  parts: AegisPart[];
  finish?: {
    reason: "end_turn" | "tool_use" | "max_tokens" | "canceled" | "error" | "permission_denied";
    time: number;
  };
  createdAt: number;
  updatedAt: number;
};
export type AegisPermission = {
  id: string;
  sessionID: string;
  tool: string;
  action: string;
  description: string;
  path: string;
  params?: unknown;
};
export type AegisTask = {
  id: string;
  parentSessionID: string;
  childSessionID?: string;
  agent: string;
  description: string;
  mutating: boolean;
  status: "queued" | "running" | "completed" | "failed" | "canceled" | "interrupted";
  result?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
};
export type AegisPermissionReply = "once" | "always" | "reject";
export type AegisEvent = { id: string } & (
  | { type: "server.connected"; properties: { version: string; directory: string } }
  | { type: "session.created" | "session.updated" | "session.deleted"; properties: AegisSession }
  | { type: "message.created" | "message.updated" | "message.deleted"; properties: AegisMessage }
  | { type: "session.status"; properties: { sessionID: string; status: "busy" | "idle" } }
  | { type: "session.error"; properties: { sessionID: string; message: string } }
  | { type: "session.compacted"; properties: { sessionID: string } }
  | { type: "permission.asked"; properties: AegisPermission }
  | {
      type: "permission.replied";
      properties: { id: string; sessionID: string; reply: AegisPermissionReply };
    }
  | { type: "task.updated"; properties: AegisTask }
);
export type AegisAttachment = { name: string; mimeType: string; data: string };
export type AegisPrompt = {
  text: string;
  model?: string;
  variant?: string;
  attachments?: AegisAttachment[];
};
export class AegisProtocolError extends Error {
  readonly code:
    | "configuration"
    | "input"
    | "request"
    | "http"
    | "response"
    | "size"
    | "models"
    | "events";
  readonly status?: number;
  constructor(code: AegisProtocolError["code"], status?: number);
}
export class AegisClient {
  constructor(options: {
    serverUrl: string;
    password: string;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  });
  health(): Promise<{
    healthy: true;
    version: string;
    pid: number;
    directory: string;
    model: AegisCurrentModel;
  }>;
  /** Validates the entire catalog, then returns only provider="beacon" entries. */
  models(): Promise<{ models: AegisModel[]; current: AegisCurrentModel }>;
  createSession(options?: { title?: string }): Promise<AegisSession>;
  messages(sessionID: string): Promise<{ messages: AegisMessage[] }>;
  prompt(
    sessionID: string,
    options: AegisPrompt,
  ): Promise<{ sessionID: string; model: AegisCurrentModel }>;
  abort(sessionID: string): Promise<void>;
  replyPermission(id: string, reply: AegisPermissionReply): Promise<void>;
  /** Full-message replacement events; no replay or automatic reconnection. */
  events(): AsyncIterableIterator<AegisEvent>;
}
