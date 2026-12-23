import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { isLoopbackHost } from "@t3tools/shared/preview";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import {
  useEnvironment,
  useEnvironmentHttpBaseUrl,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

type ThreadProps = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadHtmlArtifacts(props: ThreadProps) {
  const environment = useEnvironment(props.environmentId);
  const primaryId = usePrimaryEnvironmentId();
  const baseUrl = useEnvironmentHttpBaseUrl(props.environmentId);
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  if (!canRead || environment?.serverConfig?.environment.capabilities.htmlArtifacts !== true)
    return null;
  // An environment's loopback port isn't the client's loopback when the connection is remote.
  const local =
    primaryId === props.environmentId &&
    baseUrl !== null &&
    isLoopbackHost(new URL(baseUrl).hostname) &&
    (window.desktopBridge !== undefined || isLoopbackHost(window.location.hostname));
  return (
    <ArtifactList
      key={JSON.stringify([props.environmentId, props.threadId])}
      {...props}
      local={local}
    />
  );
}

function ArtifactList({
  environmentId,
  threadId,
  local,
}: ThreadProps & { readonly local: boolean }) {
  const gt = useGT();
  const canOpen = useAtomValue(previewEnvironment.openHtmlArtifact.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    previewEnvironment.listHtmlArtifacts({ environmentId, input: { threadId } }),
    useMessages(),
  );
  const requestUrl = useAtomCommand(previewEnvironment.openHtmlArtifact, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open(id: string) {
    if (!local || !canOpen || busy) return;
    // Preserve the initiating gesture in web browsers; desktop uses its existing system opener.
    const pending = window.desktopBridge ? null : window.open("", "_blank");
    if (!pending && !window.desktopBridge) {
      setError(gt("Allow pop-ups for this site to open HTML artifacts."));
      return;
    }
    if (pending) pending.opener = null;
    setError(null);
    setBusy(true);
    const result = await requestUrl({ environmentId, input: { threadId, id } });
    if (result._tag === "Success") {
      const { url } = result.value;
      const opened = await Promise.resolve()
        .then(() => {
          if (pending) {
            if (pending.closed) return false;
            pending.location.replace(url);
            return true;
          }
          return ensureLocalApi()
            .shell.openExternal(url)
            .then(() => true);
        })
        .catch(() => false);
      if (!opened) {
        pending?.close();
        setError(gt("Could not open the HTML artifact."));
      }
    } else {
      pending?.close();
      setError(gt("Could not open the HTML artifact."));
    }
    setBusy(false);
  }

  return (
    <div data-thread-html-artifacts>
      <ThreadDetailsSection headingId="thread-html-artifacts-heading" title={gt("HTML artifacts")}>
        {query.error ? (
          <p className="px-2 text-xs" role="alert">
            {query.error}
          </p>
        ) : null}
        {error ? (
          <p className="px-2 text-xs" role="alert">
            {error}
          </p>
        ) : null}
        {!query.isPending && !query.error && query.data?.length === 0 ? (
          <p className="px-2 text-xs">
            <T>No HTML artifacts saved in this thread.</T>
          </p>
        ) : null}
        {(query.data?.length ?? 0) > 0 && !local ? (
          <p className="px-2 text-xs">
            <T>Open these artifacts on the computer running this environment.</T>
          </p>
        ) : null}
        <ul className="m-0 list-none p-0">
          {query.data?.map(({ id, title }) => (
            <li key={id}>
              {local && canOpen ? (
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  part="row"
                  panel
                  disabled={busy}
                  onClick={() => void open(id)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <span className="truncate" dir="auto">
                    {title}
                  </span>
                </ThreadDetailsControl>
              ) : (
                <span className="block truncate px-2 text-xs" dir="auto">
                  {title}
                </span>
              )}
            </li>
          ))}
        </ul>
        <div className="px-2">
          <Button variant="ghost" size="xs" disabled={query.isPending} onClick={query.refresh}>
            <T>Refresh artifacts</T>
          </Button>
        </div>
      </ThreadDetailsSection>
    </div>
  );
}
