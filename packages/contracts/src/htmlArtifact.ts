import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";

export const HTML_ARTIFACT_MAX_BYTES = 256 * 1024;
export const HTML_ARTIFACT_MAX_TITLE_LENGTH = 120;

export const HtmlArtifactId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/u));
export const HtmlArtifactSummary = Schema.Struct({
  id: HtmlArtifactId,
  title: Schema.String,
});
export type HtmlArtifactSummary = typeof HtmlArtifactSummary.Type;

export const HtmlArtifactListInput = Schema.Struct({ threadId: ThreadId });
export const HtmlArtifactOpenInput = Schema.Struct({ threadId: ThreadId, id: HtmlArtifactId });
export const HtmlArtifactOpenResult = Schema.Struct({
  url: Schema.String.check(
    Schema.isPattern(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/artifact\/[a-f0-9]{64}$/u),
  ),
});
export type HtmlArtifactOpenResult = typeof HtmlArtifactOpenResult.Type;

export class HtmlArtifactError extends Schema.TaggedError<HtmlArtifactError>()(
  "HtmlArtifactError",
  {
    code: Schema.Literals(["invalid_input", "not_found", "limit_reached", "unavailable"]),
    message: Schema.String,
  },
) {}
