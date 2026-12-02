# Beacon one-model proof of concept

This opt-in bootstrap uses the existing OpenCode provider, not a new adapter. It
implements the protocol in the sibling Beacon CLI reference: browser SSO,
`verifyToken`, authenticated cluster discovery, and OpenAI-compatible chat completions.
It does not constitute Beacon/security approval or a validated production integration.

## In-app integration (validation pending)

The backend-managed Settings flow is implemented separately from this opt-in script.
Users of an approved server build use **Settings → Providers → Beacon account**;
they do not need the standalone Beacon CLI or these bootstrap commands. Sign in,
choose an entitled cluster, refresh models, and use an allowed tool-use model. The
backend activates the isolated Beacon OpenCode provider only after its entitlement,
health, and effective configuration checks pass. An approved OpenCode executable is
still required on the backend host; no installer runs as part of sign-in.

Model discovery normally requires the cluster `/models` allowlist. With the explicitly
approved compatibility fallback, HTTP 404 alone uses the nonempty model list from
that authenticated, entitled cluster's runtime YAML, matching the Beacon reference
client. A successful `/models` response still restricts the YAML models; empty or
invalid responses, other HTTP failures, and transport failures do not trigger the
fallback. Identity, cluster entitlement, gateway restrictions, unique model IDs, and
exact model selection remain required. Synthetic fallback checks are part of the
43 passing Node mock tests; live and native validation remain pending.

Beacon credentials remain in the backend's existing secret-storage services, not
browser state or provider configuration. Provider management permission is required
for every Beacon operation, including status. The pending callback belongs to the
session that started it; subsequent account management is environment-wide for
sessions with that permission. Sign-out stops the managed relay and removes the
owned credentials/configuration; it is not upstream revocation.

SSO uses a one-use loopback callback on the selected backend host. A browser on
another device cannot complete that callback without separately approved loopback
reachability; this is not an arbitrary remote/tunnel sign-in solution.

2026-11-30 offline evidence: backend Node mocks passed **20/20**, frontend URL/polling
helpers passed **2/2**, and the opt-in suite below passed **13/13** under Node
`22.23.0`. Syntax-only parsing passed for 17 contract/backend/runtime/script files;
TSX was not compiler-validated. Targeted whitespace checks passed. Browser tests
include relay-failure model retry and unauthenticated error recovery but remain
unexecuted. Vitest, lint/formatter, typechecks, generated Beacon i18n catalogs,
real-client/WebSocket flows, native OpenCode, and live SSO/gateway/model checks remain
blocked by the corporate pause and missing approved Node `26.13.1`/GT toolchain.
Do not treat this source implementation or mock evidence as release acceptance.

## Opt-in standalone bootstrap

Run commands from the repository root on the Aegis backend host. Node and the existing
server `yaml` dependency are required; the script installs nothing.

## Sign in and select a model

```sh
node apps/server/scripts/beacon-opencode.mjs login
node apps/server/scripts/beacon-opencode.mjs models
```

Open the printed SSO URL in your own browser. Credentials go to
`~/.aegis-code/beacon/credentials.json` with mode 0600, in a private directory.
The script does not read or modify Beacon/Aegis CLI credentials. If you have multiple
clusters, repeat commands with `--cluster CLUSTER` using an entitled cluster name.
The discovery response must include an authenticated username and a nonempty model
allowlist; missing information fails closed rather than enabling unrestricted access.

Choose an exact model ID from `models`, then send a harmless, bounded chat probe:

```sh
node apps/server/scripts/beacon-opencode.mjs probe --cluster CLUSTER --model MODEL_ID
```

The probe asks only “Reply with OK only.” and suppresses response content. It sends no
workspace files. A successful probe proves chat access, not tool/agent compatibility.
Discovered gateways require HTTPS on `ai-apps.kpit.com` or its subdomains. A different
approved gateway needs `--gateway-origin https://exact-approved-host` matching discovery;
credentials are never forwarded through redirects.

## Connect the existing OpenCode provider

Only after approval to execute the installed agent, run this in a terminal. The password
is a local OpenCode server password, not a Beacon token; do not enter tokens into commands.

```sh
read -r -s -p 'Local OpenCode password (at least 16 characters): ' BEACON_OPENCODE_PASSWORD
printf '\n'
export BEACON_OPENCODE_PASSWORD
node apps/server/scripts/beacon-opencode.mjs serve \
  --cluster CLUSTER --model MODEL_ID \
  --opencode /absolute/path/to/opencode --port 4096
unset BEACON_OPENCODE_PASSWORD
```

Keep the command running. In Aegis Settings, add/enable the existing OpenCode provider:

- **Server URL:** `http://127.0.0.1:4096`
- **Server password:** the same local password, entered through the secret setting
- **Model:** `beacon/MODEL_ID`

The address refers to the backend host, not a remote browser's computer. Serving requires
a tool-capable discovered model. OpenCode has an isolated temporary HOME/config/auth and
only the selected Beacon provider; its main and auxiliary models are identical. The
backend relay checks the selected model and uses an independent local token, so the
real gateway key is not passed to OpenCode. Child logs are suppressed and readiness is
not inferred from spawning the process. Ctrl-C stops the foreground bridge.

## Sign out

```sh
node apps/server/scripts/beacon-opencode.mjs logout
```

Stop active `serve` commands first: logout deletes only owned persisted credentials,
not gateway credentials already held in a running process. Server-side revocation is
not implemented because no revocation endpoint is confirmed.

## Validation and limitations

```sh
node --test apps/server/scripts/beacon-opencode.node-test.mjs
node --check apps/server/scripts/beacon-opencode.mjs
```

Synthetic/loopback tests cover callback state, discovery/entitlement restrictions,
credential ownership, refresh/logout, endpoint controls, relay cancellation/statuses,
and gateway-key isolation. Real SSO, gateway calls, streamed tool use, OpenCode SDK
availability and the integrated Aegis UI still need validation. Native lint/typecheck/
build execution remains paused pending the recorded IT approval. The current runtime
is Node 22.23.0; the repository pins 26.13.1.

Runtime gateway keys and entitlements are startup snapshots: restart `serve` after
rotation/revocation. There is no cross-process refresh lock, OS-backed credential store,
execution sandbox, or comprehensive outbound egress policy. OpenCode may resolve its
SDK dependencies itself; this bootstrap neither installs nor approves them. Do not
claim pilot/release acceptance from the unit tests alone.
