import {
  BeaconClient,
  BeaconError,
  discoveryFailureMessage,
  requestJson,
} from "./beaconPlatformProtocol.mjs";

const safeErrors = new WeakSet();
const genericFailure =
  "Beacon text generation failed. Check Beacon sign-in and the selected cluster model.";

export function textGenerationFailureMessage(error) {
  return error instanceof BeaconError && safeErrors.has(error) ? error.message : genericFailure;
}

function failure(detail, status) {
  const error = new BeaconError(`Beacon text generation failed: ${detail}`, status);
  safeErrors.add(error);
  return error;
}

function httpFailure(status) {
  const categories = {
    400: "request rejected; the selected model or gateway may not support this request",
    401: "authentication rejected; check Beacon sign-in",
    403: "access denied; check cluster and model entitlement",
    429: "rate limit or quota exceeded; retry later",
  };
  return Number.isInteger(status) && status >= 400 && status <= 599
    ? `${categories[status] ?? "upstream request failed"} (HTTP ${status})`
    : "network, TLS, redirect, timeout, cancellation, or invalid response";
}

export function isManagedTextGeneration(input) {
  return (
    input.instanceId === "aegis-beacon" &&
    input.enabled === true &&
    typeof input.config.runtimeHome === "string" &&
    /^(?:\/|[A-Za-z]:[\\/])/u.test(input.config.runtimeHome) &&
    typeof input.config.cluster === "string" &&
    input.config.cluster.trim().length > 0 &&
    Array.isArray(input.config.customModels) &&
    input.config.customModels.length > 0
  );
}

export function decodeCredentials(bytes) {
  const value = JSON.parse(new TextDecoder().decode(bytes));
  const token = (value) =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 16384 &&
    !/[\s\x00-\x1f\x7f]/u.test(value);
  if (
    !token(value?.accessToken) ||
    !token(value?.refreshToken) ||
    !Number.isFinite(value?.expiresAt) ||
    value.expiresAt <= 0
  )
    throw new BeaconError("Beacon credentials are unavailable.");
  return {
    accessToken: value.accessToken,
    refreshToken: value.refreshToken,
    expiresAt: value.expiresAt,
  };
}

export async function generateText(input, request, store, { fetchImpl = fetch, signal } = {}) {
  let stage = "request validation";
  try {
    const configured = input.config.customModels?.find(
      (entry) => (typeof entry === "string" ? entry : entry.slug) === request.modelSelection.model,
    );
    if (
      !isManagedTextGeneration(input) ||
      request.modelSelection.instanceId !== input.instanceId ||
      !configured ||
      request.investigate ||
      request.attachments?.length
    )
      throw failure("unsupported request.");
    stage = "model discovery or gateway key selection";
    const client = new BeaconClient({ store, fetchImpl, signal });
    const model = await client.selected({
      cluster: input.config.cluster,
      model: request.modelSelection.model,
      modelName: typeof configured === "string" ? undefined : configured.name,
    });
    stage = "gateway completion";
    const result = await requestJson(
      `${model.apiBase}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${model.key}`,
          "X-Beacon-CLI-Version": "1.9.11",
        },
        body: JSON.stringify({
          model: model.id,
          messages: [{ role: "user", content: request.prompt }],
          max_tokens:
            Number.isInteger(model.maxTokens) && model.maxTokens > 0
              ? Math.min(4096, model.maxTokens)
              : 4096,
          stream: false,
        }),
      },
      fetchImpl,
      signal,
    );
    if (result?.choices?.[0]?.finish_reason === "length")
      throw failure("gateway response was truncated by the output token limit.");
    const message = result?.choices?.[0]?.message;
    if (
      !Array.isArray(result?.choices) ||
      result.choices.length !== 1 ||
      message?.tool_calls?.length ||
      message?.function_call ||
      typeof message?.content !== "string" ||
      !message.content.trim()
    )
      throw failure("gateway returned empty, tool-based, or invalid text output.");
    return message.content;
  } catch (error) {
    if (error instanceof BeaconError && safeErrors.has(error)) throw error;
    const discovery = discoveryFailureMessage(error);
    const detail =
      error instanceof BeaconError && error.discoveryStage
        ? `${discovery}${Number.isInteger(error.status) ? ` ${httpFailure(error.status)}.` : ""}`
        : `${stage}: ${httpFailure(error instanceof BeaconError ? error.status : undefined)}.`;
    throw failure(detail, error instanceof BeaconError ? error.status : undefined);
  }
}
