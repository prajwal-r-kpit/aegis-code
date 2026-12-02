import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { AegisClient, AegisProtocolError } from "./aegisProtocol.mjs";

const current = { id: "gpt-6.1-sol", variant: "high" };
const model = {
  id: current.id,
  name: "GPT Sol",
  provider: "beacon",
  contextWindow: 128000,
  maxOutputTokens: 16384,
  canReason: true,
  variants: ["high"],
  supportsAttachments: true,
};
const session = {
  id: "session-1",
  title: "Test",
  status: "idle",
  messageCount: 0,
  contextTokens: 0,
  cost: 0,
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  createdAt: 1,
  updatedAt: 1,
};
const message = {
  id: "message-1",
  sessionID: session.id,
  role: "assistant",
  parts: [{ type: "text", text: "héllo" }],
  createdAt: 1,
  updatedAt: 2,
};
const json = (v, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const client = (fetchImpl, options = {}) =>
  new AegisClient({
    serverUrl: "http://127.0.0.1:12345",
    password: "mock-password",
    fetchImpl,
    ...options,
  });
const safe = (code) => (error) => {
  NodeAssert.ok(error instanceof AegisProtocolError);
  NodeAssert.equal(error.code, code);
  NodeAssert.doesNotMatch(
    `${error.message} ${error.stack}`,
    /secret-body|mock-password|evil\.example/,
  );
  NodeAssert.equal(error.cause, undefined);
  return true;
};
const encode = (name, properties, id = "1", ending = "\n") =>
  [
    `id: ${id}`,
    `event: ${name}`,
    `data: ${JSON.stringify({ type: name, properties })}`,
    "",
    "",
  ].join(ending);
function stream(chunks, onCancel = () => {}) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks)
          controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        controller.close();
      },
      cancel: onCancel,
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const collect = async (c) => {
  const events = [];
  for await (const event of c.events()) events.push(event);
  return events;
};

NodeTest.test("accepts canonical loopback-only URLs without making requests", () => {
  for (const serverUrl of [
    "http://127.0.0.1:12345",
    "https://localhost:12345/",
    "http://[::1]:12345",
    "http://127.0.0.2:12345",
  ]) {
    client(() => NodeAssert.fail("network forbidden"), { serverUrl });
  }
  for (const serverUrl of [
    "http://evil.example:12345",
    "http://192.168.1.1",
    "http://0.0.0.0",
    "http://127.1",
    "http://2130706433",
    "http://0177.0.0.1",
    "http://user:secret@127.0.0.1",
    "http://127.0.0.1/path",
    "http://127.0.0.1/?x=1",
    "http://127.0.0.1/#x",
    "file:///tmp/a",
    "http://127.0.0.1/%2e",
    "http://localhost.evil.example",
    "http://LOCALHOST",
  ]) {
    NodeAssert.throws(
      () => client(() => NodeAssert.fail("network forbidden"), { serverUrl }),
      safe("configuration"),
    );
  }
  for (const password of ["", "bad\nheader", "with space", "é", null])
    NodeAssert.throws(() => client(() => {}, { password }), safe("configuration"));
  NodeAssert.throws(() => new AegisClient(null), safe("configuration"));
});

NodeTest.test("exact HTTP wire payloads, authenticated redirect-error requests", async () => {
  const calls = [];
  const responses = [
    json({ healthy: true, version: "1", pid: 123, directory: "/mock", model: current }),
    json({ models: [model, { ...model, id: "other", provider: "openai" }], current }),
    json(session, 201),
    json({ messages: [message] }),
    json({ sessionID: session.id, model: current }, 202),
    new Response(null, { status: 204 }),
    new Response(null, { status: 204 }),
  ];
  const c = client(async (url, options) => {
    calls.push({ url, ...options });
    return responses.shift();
  });
  NodeAssert.equal((await c.health()).healthy, true);
  NodeAssert.deepEqual(await c.models(), { models: [model], current });
  NodeAssert.deepEqual(await c.createSession({ title: "Test", ignored: "not on wire" }), session);
  NodeAssert.deepEqual(await c.messages(session.id), { messages: [message] });
  const attachments = [{ name: "shot.png", mimeType: "image/png", data: "aGk=", ignored: true }];
  NodeAssert.deepEqual(
    await c.prompt(session.id, { text: "Fix", model: current.id, variant: "high", attachments }),
    { sessionID: session.id, model: current },
  );
  await c.abort(session.id);
  await c.replyPermission("permission-1", "once");
  NodeAssert.deepEqual(
    calls.map((v) => [new URL(v.url).pathname, v.method]),
    [
      ["/health", "GET"],
      ["/models", "GET"],
      ["/sessions", "POST"],
      ["/sessions/session-1/messages", "GET"],
      ["/sessions/session-1/prompt", "POST"],
      ["/sessions/session-1/abort", "POST"],
      ["/permissions/permission-1/reply", "POST"],
    ],
  );
  for (const call of calls) {
    NodeAssert.equal(call.headers.Authorization, "Bearer mock-password");
    NodeAssert.equal(call.redirect, "error");
    NodeAssert.ok(call.signal instanceof AbortSignal);
    NodeAssert.equal(call.headers.Origin, undefined);
  }
  NodeAssert.deepEqual(JSON.parse(calls[2].body), { title: "Test" });
  NodeAssert.deepEqual(JSON.parse(calls[4].body), {
    text: "Fix",
    model: current.id,
    variant: "high",
    attachments: [{ name: "shot.png", mimeType: "image/png", data: "aGk=" }],
  });
  NodeAssert.deepEqual(JSON.parse(calls[6].body), { reply: "once" });
  NodeAssert.equal(calls[5].body, undefined);
});

NodeTest.test(
  "catalog rejects malformed, empty, duplicate, unsafe and absent Beacon models",
  async () => {
    for (const models of [
      [],
      [model, model],
      [{ ...model, id: "../evil" }],
      [{ ...model, id: "https://evil.example" }],
      [{ ...model, name: "" }],
      [{ ...model, variants: ["high", "high"] }],
      [{ ...model, contextWindow: -1 }],
      [{ ...model, supportsAttachments: "true" }],
      [{ ...model, provider: "openai" }],
      [model, { ...model, id: "other", provider: "openai", variants: null }],
    ]) {
      await NodeAssert.rejects(
        client(async () => json({ models, current })).models(),
        safe("models"),
      );
    }
    await NodeAssert.rejects(
      client(async () =>
        json({ models: [model], current: { id: "missing", variant: "" } }),
      ).models(),
      safe("models"),
    );
    await NodeAssert.rejects(
      client(async () =>
        json({ models: [model], current: { ...current, variant: "unknown" } }),
      ).models(),
      safe("models"),
    );
  },
);

NodeTest.test(
  "invalid request inputs fail before fetch, including route injection and attachments",
  async () => {
    const c = client(() => NodeAssert.fail("fetch must not run"));
    await NodeAssert.rejects(c.messages("../secret-body"), safe("input"));
    await NodeAssert.rejects(c.abort("x?secret-body"), safe("input"));
    await NodeAssert.rejects(c.replyPermission("permission-1", "yes"), safe("input"));
    await NodeAssert.rejects(c.createSession(null), safe("input"));
    await NodeAssert.rejects(c.prompt(session.id, null), safe("input"));
    for (const options of [
      { text: " " },
      { text: "x", model: "../evil" },
      { text: "x", variant: "high\n" },
      { text: "x", attachments: [{ name: "x", mimeType: "text/plain", data: "aGk=" }] },
      { text: "x", attachments: [{ name: "x", mimeType: "image/png", data: "%%%=" }] },
      {
        text: "x",
        attachments: Array.from({ length: 6 }, () => ({
          name: "x",
          mimeType: "image/png",
          data: "aGk=",
        })),
      },
      { text: "x".repeat(1024 * 1024 + 1) },
    ])
      await NodeAssert.rejects(c.prompt(session.id, options), safe("input"));
  },
);

NodeTest.test(
  "fixed errors hide HTTP bodies, network errors, redirects, invalid JSON and schemas",
  async () => {
    const rejected = client(async () =>
      json({ error: { message: "secret-body mock-password http://evil.example" } }, 401),
    );
    await NodeAssert.rejects(rejected.health(), (e) => {
      safe("http")(e);
      NodeAssert.equal(e.status, 401);
      return true;
    });
    await NodeAssert.rejects(
      client(async () => {
        throw new Error("secret-body mock-password http://evil.example");
      }).health(),
      safe("request"),
    );
    await NodeAssert.rejects(
      client(async () => new Response("secret-body", { status: 302 })).health(),
      safe("http"),
    );
    await NodeAssert.rejects(
      client(
        async () =>
          new Response("secret-body", { headers: { "content-type": "application/json" } }),
      ).health(),
      safe("response"),
    );
    await NodeAssert.rejects(
      client(async () => json({ healthy: true })).health(),
      safe("response"),
    );
    await NodeAssert.rejects(
      client(async () => json({ messages: [{ ...message, sessionID: "other" }] })).messages(
        session.id,
      ),
      safe("response"),
    );
    await NodeAssert.rejects(
      client(async () => json({ sessionID: session.id, model: current })).abort(session.id),
      safe("response"),
    );
  },
);

NodeTest.test("bounded JSON reads cancel oversized streams", async () => {
  let canceled = false;
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
    },
    cancel() {
      canceled = true;
    },
  });
  await NodeAssert.rejects(
    client(
      async () => new Response(body, { headers: { "content-type": "application/json" } }),
    ).health(),
    safe("size"),
  );
  NodeAssert.equal(canceled, true);
});

NodeTest.test(
  "SSE handles byte-fragmented UTF-8, CRLF, comments and complete replacement messages",
  async () => {
    const raw =
      ": ping\r\n\r\n" +
      encode("server.connected", { version: "1", directory: "/mock" }, "1", "\r\n") +
      encode("message.updated", message, "2", "\r\n") +
      encode(
        "message.updated",
        { ...message, parts: [{ type: "text", text: "héllo again" }] },
        "3",
        "\r\n",
      );
    const bytes = new TextEncoder().encode(raw);
    const events = await collect(
      client(async (_, options) => {
        NodeAssert.equal(options.headers.Accept, "text/event-stream");
        NodeAssert.equal(options.redirect, "error");
        NodeAssert.equal(options.headers.Authorization, "Bearer mock-password");
        return stream([...bytes].map((b) => new Uint8Array([b])));
      }),
    );
    NodeAssert.equal(events.length, 3);
    NodeAssert.equal(events[1].id, "2");
    NodeAssert.deepEqual(events[1].properties, message);
    NodeAssert.equal(events[2].properties.id, message.id);
    NodeAssert.deepEqual(events[2].properties.parts, [{ type: "text", text: "héllo again" }]);
  },
);

NodeTest.test(
  "SSE joins multiline data and rejects aggregate frame overflow and invalid UTF-8",
  async () => {
    const connected = encode("server.connected", { version: "1", directory: "/mock" });
    const multiline =
      'id: 2\nevent: session.status\ndata: {"type":"session.status",\ndata: "properties":{"sessionID":"session-1","status":"idle"}}\n\n';
    const events = await collect(client(async () => stream([connected, multiline])));
    NodeAssert.equal(events[1].properties.status, "idle");
    await NodeAssert.rejects(
      collect(
        client(async () =>
          stream([connected, "data: " + "x".repeat(3 * 1024 * 1024), "x".repeat(2 * 1024 * 1024)]),
        ),
      ),
      safe("size"),
    );
    await NodeAssert.rejects(
      collect(client(async () => stream([connected, new Uint8Array([0xff])]))),
      safe("events"),
    );
    await NodeAssert.rejects(collect(client(async () => stream([]))), safe("events"));
  },
);

NodeTest.test(
  "SSE validates all documented event families and Go omitted part fields",
  async () => {
    const omitted = {
      ...message,
      parts: [
        { type: "text" },
        { type: "reasoning" },
        { type: "tool_call", id: "call-1", finished: false },
        { type: "tool_result", toolCallID: "call-1", isError: false },
        { type: "image" },
        { type: "image_url" },
      ],
    };
    const entries = [
      ["session.created", session],
      ["session.updated", session],
      ["session.deleted", session],
      ["session.status", { sessionID: session.id, status: "busy" }],
      ["session.error", { sessionID: session.id, message: "failed" }],
      ["session.compacted", { sessionID: session.id }],
      ["message.created", omitted],
      ["message.updated", omitted],
      ["message.deleted", omitted],
      [
        "permission.asked",
        {
          id: "permission-1",
          sessionID: session.id,
          tool: "bash",
          action: "execute",
          description: "run",
          path: "",
          params: { command: "pwd" },
        },
      ],
      ["permission.replied", { id: "permission-1", sessionID: session.id, reply: "reject" }],
      [
        "task.updated",
        {
          id: "task-1",
          parentSessionID: session.id,
          agent: "coder",
          description: "work",
          mutating: true,
          status: "running",
          createdAt: 1,
        },
      ],
    ];
    const raw =
      encode("server.connected", { version: "1", directory: "/mock" }) +
      entries.map(([type, properties], i) => encode(type, properties, String(i + 2))).join("");
    const result = await collect(client(async () => stream([raw])));
    NodeAssert.equal(result.length, entries.length + 1);
  },
);

NodeTest.test(
  "SSE rejects corrupt, mismatched, truncated, oversized and invalid-schema frames safely",
  async () => {
    const connected = encode("server.connected", { version: "1", directory: "/mock" });
    for (const raw of [
      encode("message.updated", message),
      connected + "id: 2\nevent: message.updated\ndata: secret-body\n\n",
      connected + encode("message.updated", { ...message, role: "system" }, "2"),
      connected +
        'id: 2\nevent: session.status\ndata: {"type":"session.error","properties":{"sessionID":"session-1","message":"secret-body"}}\n\n',
      connected + "data: {",
      connected + encode("unknown", {}, "2"),
    ]) {
      await NodeAssert.rejects(collect(client(async () => stream([raw]))), safe("events"));
    }
    await NodeAssert.rejects(
      collect(client(async () => stream(["x".repeat(4 * 1024 * 1024 + 1)]))),
      safe("size"),
    );
    await NodeAssert.rejects(
      collect(client(async () => json({ secret: "secret-body" }))),
      safe("events"),
    );
  },
);

NodeTest.test(
  "breaking SSE iteration cancels reader and aborts transport; external signal propagates",
  async () => {
    let canceled = false,
      requestSignal;
    const external = new AbortController();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            encode("server.connected", { version: "1", directory: "/mock" }),
          ),
        );
      },
      cancel() {
        canceled = true;
      },
    });
    const c = client(
      async (_, options) => {
        requestSignal = options.signal;
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
      { signal: external.signal },
    );
    for await (const event of c.events()) {
      NodeAssert.equal(event.type, "server.connected");
      break;
    }
    NodeAssert.equal(canceled, true);
    NodeAssert.equal(requestSignal.aborted, true);
    const d = client(
      async (_, options) => {
        external.abort();
        NodeAssert.equal(options.signal.aborted, true);
        throw new Error("secret-body");
      },
      { signal: external.signal },
    );
    await NodeAssert.rejects(d.health(), safe("request"));
  },
);
