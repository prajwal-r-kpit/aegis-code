import { BeaconClient, BeaconError, requestJson } from "./beaconPlatformProtocol.mjs";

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
  try {
    if (
      !isManagedTextGeneration(input) ||
      request.modelSelection.instanceId !== input.instanceId ||
      !input.config.customModels.some(
        (entry) =>
          (typeof entry === "string" ? entry : entry.slug) === request.modelSelection.model,
      ) ||
      request.investigate ||
      request.attachments?.length
    )
      throw new BeaconError("Unsupported Beacon text generation request.");
    const client = new BeaconClient({ store, fetchImpl, signal });
    const model = await client.selected({
      cluster: input.config.cluster,
      model: request.modelSelection.model,
    });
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
          tool_choice: "none",
        }),
      },
      fetchImpl,
      signal,
    );
    const message = result?.choices?.[0]?.message;
    if (
      !Array.isArray(result?.choices) ||
      result.choices.length !== 1 ||
      result.choices[0]?.finish_reason === "length" ||
      message?.tool_calls?.length ||
      message?.function_call ||
      typeof message?.content !== "string" ||
      !message.content.trim()
    )
      throw new BeaconError("Invalid Beacon text generation response.");
    return message.content;
  } catch {
    throw new BeaconError(
      "Beacon text generation failed. Check Beacon sign-in and the selected cluster model.",
    );
  }
}
