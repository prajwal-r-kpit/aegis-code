const MAX_RESPONSE = 4 * 1024 * 1024;
const MAX_EVENT = 4 * 1024 * 1024;
const MAX_TEXT = 1024 * 1024;
const MAX_ATTACHMENT = 5 * 1024 * 1024;
const encoder = new TextEncoder();
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string";
const id = (v) =>
  text(v) &&
  /^[A-Za-z0-9][A-Za-z0-9_.:@/+ -]{0,159}$/.test(v) &&
  !v.includes("..") &&
  !v.includes("://") &&
  v.trim() === v;
const routeID = (v) => text(v) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(v);
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const number = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const oneOf = (v, values) => values.includes(v);
const optional = (v, check) => v === undefined || check(v);
const array = (v, check, limit = 10000) => Array.isArray(v) && v.length <= limit && v.every(check);
const attachment = (a) =>
  object(a) &&
  text(a.name) &&
  a.name.length <= 1024 &&
  text(a.mimeType) &&
  /^image\/[A-Za-z0-9.+-]+$/.test(a.mimeType) &&
  text(a.data) &&
  a.data.length > 0 &&
  a.data.length % 4 === 0 &&
  a.data.length <= 4 * Math.ceil(MAX_ATTACHMENT / 3) &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(a.data) &&
  (a.data.length / 4) * 3 - (a.data.endsWith("==") ? 2 : a.data.endsWith("=") ? 1 : 0) <=
    MAX_ATTACHMENT;
const variant = (v) => text(v) && (v === "" || /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v));
const status = (v) => oneOf(v, ["busy", "idle"]);
const reply = (v) => oneOf(v, ["once", "always", "reject"]);

export class AegisProtocolError extends Error {
  constructor(code, status) {
    const messages = {
      configuration: "Aegis server configuration is invalid.",
      input: "Aegis request input is invalid.",
      request: "Aegis request failed.",
      http: "Aegis server rejected the request.",
      response: "Aegis server response is invalid.",
      size: "Aegis server response exceeds the size limit.",
      models: "Aegis server model catalog is invalid or has no Beacon models.",
      events: "Aegis server event stream is invalid.",
    };
    super(messages[code] ?? messages.request);
    this.name = "AegisProtocolError";
    this.code = Object.hasOwn(messages, code) ? code : "request";
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.status = status;
  }
}
const fail = (code) => {
  throw new AegisProtocolError(code);
};
const check = (condition, code = "response") => {
  if (!condition) fail(code);
};

function serverOrigin(value) {
  try {
    check(text(value) && !/[\s\\%]/.test(value), "configuration");
    const u = new URL(value);
    const host = u.hostname;
    const loopback =
      host === "localhost" ||
      host === "[::1]" ||
      /^127\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(host);
    // Reject URL parser aliases (decimal/octal IPv4), credentials and non-root endpoints.
    const authority = value.match(/^https?:\/\/([^/]+)\/?$/)?.[1];
    check(
      loopback &&
        authority === u.host &&
        ["http:", "https:"].includes(u.protocol) &&
        !u.username &&
        !u.password &&
        u.pathname === "/" &&
        !u.search &&
        !u.hash,
      "configuration",
    );
    return u.origin;
  } catch {
    fail("configuration");
  }
}

const currentModel = (v) => object(v) && id(v.id) && variant(v.variant);
const usage = (v) =>
  object(v) &&
  [v.inputTokens, v.outputTokens, v.cacheReadTokens, v.cacheWriteTokens].every(integer);
const session = (v) =>
  object(v) &&
  routeID(v.id) &&
  optional(v.parentID, routeID) &&
  text(v.title) &&
  status(v.status) &&
  [v.messageCount, v.contextTokens, v.createdAt, v.updatedAt].every(integer) &&
  usage(v.usage) &&
  number(v.cost);
const part = (v) => {
  if (!object(v)) return false;
  switch (v.type) {
    // Go's omitempty drops empty strings and zero sizes, even on required part fields.
    case "text":
    case "reasoning":
      return optional(v.text, text);
    case "tool_call":
      return (
        routeID(v.id) &&
        optional(v.name, text) &&
        optional(v.input, text) &&
        typeof v.finished === "boolean"
      );
    case "tool_result":
      return (
        routeID(v.toolCallID) &&
        [v.name, v.content, v.metadata, v.mimeType].every((s) => optional(s, text)) &&
        typeof v.isError === "boolean" &&
        optional(v.size, integer)
      );
    case "image":
      return optional(v.mimeType, text) && optional(v.path, text) && optional(v.size, integer);
    case "image_url":
      return optional(v.url, text);
    default:
      return false;
  }
};
const message = (v) =>
  object(v) &&
  routeID(v.id) &&
  routeID(v.sessionID) &&
  oneOf(v.role, ["user", "assistant", "tool"]) &&
  optional(v.model, id) &&
  array(v.parts, part) &&
  [v.createdAt, v.updatedAt].every(integer) &&
  optional(
    v.finish,
    (f) =>
      object(f) &&
      oneOf(f.reason, [
        "end_turn",
        "tool_use",
        "max_tokens",
        "canceled",
        "error",
        "permission_denied",
      ]) &&
      integer(f.time),
  );
const model = (v) =>
  object(v) &&
  id(v.id) &&
  text(v.name) &&
  v.name.trim().length > 0 &&
  id(v.provider) &&
  [v.contextWindow, v.maxOutputTokens].every(integer) &&
  typeof v.canReason === "boolean" &&
  typeof v.supportsAttachments === "boolean" &&
  array(v.variants, (s) => variant(s) && s !== "", 64) &&
  new Set(v.variants).size === v.variants.length;
const permission = (v) =>
  object(v) &&
  routeID(v.id) &&
  routeID(v.sessionID) &&
  [v.tool, v.action, v.description, v.path].every(text);
const task = (v) =>
  object(v) &&
  routeID(v.id) &&
  routeID(v.parentSessionID) &&
  optional(v.childSessionID, routeID) &&
  text(v.agent) &&
  text(v.description) &&
  typeof v.mutating === "boolean" &&
  oneOf(v.status, ["queued", "running", "completed", "failed", "canceled", "interrupted"]) &&
  [v.result, v.error].every((s) => optional(s, text)) &&
  integer(v.createdAt) &&
  [v.startedAt, v.finishedAt].every((s) => optional(s, integer));
function eventValid(v) {
  if (!object(v) || !object(v.properties)) return false;
  const p = v.properties;
  switch (v.type) {
    case "server.connected":
      return text(p.version) && text(p.directory);
    case "session.created":
    case "session.updated":
    case "session.deleted":
      return session(p);
    case "message.created":
    case "message.updated":
    case "message.deleted":
      return message(p);
    case "session.status":
      return routeID(p.sessionID) && status(p.status);
    case "session.error":
      return routeID(p.sessionID) && text(p.message);
    case "session.compacted":
      return routeID(p.sessionID);
    case "permission.asked":
      return permission(p);
    case "permission.replied":
      return routeID(p.id) && routeID(p.sessionID) && reply(p.reply);
    case "task.updated":
      return task(p);
    default:
      return false;
  }
}
const cancel = (body) => {
  try {
    void body?.cancel().catch(() => {});
  } catch {}
};

export class AegisClient {
  #origin;
  #password;
  #fetch;
  #signal;
  constructor(options = {}) {
    check(object(options), "configuration");
    const { serverUrl, password, fetchImpl = globalThis.fetch, signal } = options;
    this.#origin = serverOrigin(serverUrl);
    check(
      text(password) &&
        password.length > 0 &&
        password.length <= 16384 &&
        !/[\s\x00-\x1f\x7f-\uffff]/.test(password),
      "configuration",
    );
    check(
      typeof fetchImpl === "function" && (signal === undefined || signal instanceof AbortSignal),
      "configuration",
    );
    this.#password = password;
    this.#fetch = fetchImpl;
    this.#signal = signal;
  }
  async #open(path, method, body, signal, accept = "application/json") {
    let response;
    try {
      response = await this.#fetch(`${this.#origin}${path}`, {
        method,
        redirect: "error",
        signal,
        headers: {
          Authorization: `Bearer ${this.#password}`,
          Accept: accept,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      fail("request");
    }
    check(response && Number.isInteger(response.status), "response");
    if (response.redirected || response.status < 200 || response.status >= 300) {
      cancel(response.body);
      throw new AegisProtocolError("http", response.status);
    }
    return response;
  }
  async #json(path, method = "GET", body, empty = false) {
    const signal = this.#signal
      ? AbortSignal.any([this.#signal, AbortSignal.timeout(20000)])
      : AbortSignal.timeout(20000);
    const response = await this.#open(path, method, body, signal);
    if (empty) {
      cancel(response.body);
      check(response.status === 204);
      return;
    }
    let reader;
    let raw = "";
    let size = 0;
    let failure;
    try {
      check(/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""));
      check(response.body && typeof response.body.getReader === "function");
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE) {
          failure = "size";
          break;
        }
        raw += decoder.decode(value, { stream: true });
      }
      if (!failure) raw += decoder.decode();
    } catch {
      failure = "response";
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch {}
        reader.releaseLock();
      } else cancel(response.body);
    }
    if (failure) fail(failure);
    try {
      return JSON.parse(raw);
    } catch {
      fail("response");
    }
  }
  async health() {
    const v = await this.#json("/health");
    check(
      object(v) &&
        v.healthy === true &&
        text(v.version) &&
        integer(v.pid) &&
        text(v.directory) &&
        currentModel(v.model),
    );
    return v;
  }
  async models() {
    const v = await this.#json("/models");
    check(
      object(v) &&
        array(v.models, model, 1000) &&
        v.models.length > 0 &&
        currentModel(v.current) &&
        new Set(v.models.map((m) => m.id)).size === v.models.length,
      "models",
    );
    const active = v.models.find((m) => m.id === v.current.id);
    check(
      active && (v.current.variant === "" || active.variants.includes(v.current.variant)),
      "models",
    );
    const models = v.models.filter((m) => m.provider === "beacon");
    check(models.length > 0, "models");
    return { models, current: v.current };
  }
  async createSession(options = {}) {
    check(object(options), "input");
    const { title } = options;
    check(
      optional(title, (s) => text(s) && encoder.encode(s).byteLength <= MAX_TEXT),
      "input",
    );
    const v = await this.#json("/sessions", "POST", title === undefined ? {} : { title });
    check(session(v));
    return v;
  }
  async messages(sessionID) {
    check(routeID(sessionID), "input");
    const v = await this.#json(`/sessions/${sessionID}/messages`);
    check(
      object(v) &&
        array(v.messages, (m) => message(m) && m.sessionID === sessionID) &&
        new Set(v.messages.map((m) => m.id)).size === v.messages.length,
    );
    return v;
  }
  async prompt(sessionID, options = {}) {
    check(object(options), "input");
    const { text: input, model: selected, variant: effort, attachments } = options;
    check(
      routeID(sessionID) &&
        text(input) &&
        encoder.encode(input).byteLength <= MAX_TEXT &&
        optional(selected, id) &&
        optional(effort, variant),
      "input",
    );
    check(
      optional(attachments, (list) => array(list, attachment, 5)),
      "input",
    );
    check(input.trim().length > 0 || attachments?.length > 0, "input");
    const payload = {
      text: input,
      ...(selected === undefined ? {} : { model: selected }),
      ...(effort === undefined ? {} : { variant: effort }),
      ...(attachments === undefined
        ? {}
        : {
            attachments: attachments.map(({ name, mimeType, data }) => ({ name, mimeType, data })),
          }),
    };
    const v = await this.#json(`/sessions/${sessionID}/prompt`, "POST", payload);
    check(object(v) && v.sessionID === sessionID && currentModel(v.model));
    return v;
  }
  async abort(sessionID) {
    check(routeID(sessionID), "input");
    await this.#json(`/sessions/${sessionID}/abort`, "POST", undefined, true);
  }
  async replyPermission(permissionID, decision) {
    check(routeID(permissionID) && reply(decision), "input");
    await this.#json(`/permissions/${permissionID}/reply`, "POST", { reply: decision }, true);
  }
  async *events() {
    const controller = new AbortController();
    const signal = this.#signal
      ? AbortSignal.any([this.#signal, controller.signal])
      : controller.signal;
    let timer = setTimeout(() => controller.abort(), 20000);
    let reader;
    let response;
    try {
      response = await this.#open("/event", "GET", undefined, signal, "text/event-stream");
      clearTimeout(timer);
      check(
        /^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""),
        "events",
      );
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "",
        data = [],
        name = "",
        eventID = "",
        frameSize = 0,
        first = true;
      while (true) {
        timer = setTimeout(() => controller.abort(), 45000);
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) {
          check(
            !first && buffer === "" && data.length === 0 && name === "" && eventID === "",
            "events",
          );
          break;
        }
        check(value.byteLength <= MAX_EVENT, "size");
        buffer += decoder.decode(value, { stream: true });
        let newline;
        while ((newline = buffer.search(/[\r\n]/)) !== -1) {
          if (buffer[newline] === "\r" && newline === buffer.length - 1) break;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(
            newline + (buffer[newline] === "\r" && buffer[newline + 1] === "\n" ? 2 : 1),
          );
          frameSize += encoder.encode(line).byteLength + 1;
          check(frameSize <= MAX_EVENT, "size");
          if (line === "") {
            if (data.length) {
              const v = JSON.parse(data.join("\n"));
              check(
                eventValid(v) &&
                  v.type === name &&
                  /^\d{1,20}$/.test(eventID) &&
                  (!first || name === "server.connected"),
                "events",
              );
              first = false;
              // message.updated is a full replacement, never a text delta.
              yield { id: eventID, type: v.type, properties: v.properties };
            } else check(name === "" && eventID === "", "events");
            data = [];
            name = "";
            eventID = "";
            frameSize = 0;
          } else if (!line.startsWith(":")) {
            const colon = line.indexOf(":");
            const key = colon < 0 ? line : line.slice(0, colon);
            const val = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
            if (key === "data") data.push(val);
            else if (key === "event") name = val;
            else if (key === "id") eventID = val;
          }
        }
        check(frameSize + encoder.encode(buffer).byteLength <= MAX_EVENT, "size");
      }
      decoder.decode();
    } catch (error) {
      if (error instanceof AegisProtocolError) throw error;
      fail("events");
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (reader) {
        try {
          await reader.cancel();
        } catch {}
        reader.releaseLock();
      } else cancel(response?.body);
    }
  }
}
