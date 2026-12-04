import { useAtomValue } from "@effect/atom-react";
import { isManagedDriverAllowed, ProviderDriverKind, type EnvironmentId } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { BeaconSetupContent, useBeaconSetup } from "./BeaconSettings";
import {
  beaconStartupEligible,
  beaconStartupOpen,
  settleBeaconStartup,
} from "./BeaconStartup.logic";

export function BeaconStartupCoordinator({
  enabled,
  children,
}: {
  readonly enabled: boolean;
  readonly children?: ReactNode;
}) {
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const primaryId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const draftEnvironmentId = useComposerDraftStore((store) =>
    shownTarget?.kind === "draft"
      ? store.getDraftSession(shownTarget.draftId)?.environmentId
      : null,
  );
  const selectedId =
    shownTarget?.kind === "server"
      ? shownTarget.threadRef.environmentId
      : (draftEnvironmentId ?? primaryId);
  // Hosted clients have no primary; only use a fallback when there is no ambiguous choice.
  const environmentId =
    selectedId ?? (environments.length === 1 ? environments[0]?.environmentId : null);
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const [settled, setSettled] = useState<readonly EnvironmentId[]>([]);
  const finish = (id: EnvironmentId) => setSettled((current) => settleBeaconStartup(current, id));
  return enabled &&
    environment?.connection.phase === "connected" &&
    environment.serverConfig !== null ? (
    <BeaconStartupEnvironment
      key={environment.environmentId}
      environmentId={environment.environmentId}
      label={environment.label}
      suppressed={modalOpen}
      settled={settled.includes(environment.environmentId)}
      onSettled={finish}
    >
      {children}
    </BeaconStartupEnvironment>
  ) : (
    children
  );
}

function BeaconStartupEnvironment({
  environmentId,
  label,
  suppressed,
  settled,
  onSettled,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly suppressed: boolean;
  readonly settled: boolean;
  readonly onSettled: (environmentId: EnvironmentId) => void;
  readonly children?: ReactNode;
}) {
  const permitted = useAtomValue(serverEnvironment.beaconStatus.permissionAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const eligible =
    beaconStartupEligible({ connected: true, permitted, hasConfig: config !== null }) &&
    isManagedDriverAllowed(config?.managedPolicy, ProviderDriverKind.make("beacon"));
  return eligible ? (
    <BeaconStartupDialog
      environmentId={environmentId}
      label={label}
      suppressed={suppressed}
      settled={settled}
      onSettled={onSettled}
    >
      {children}
    </BeaconStartupDialog>
  ) : (
    children
  );
}

function BeaconStartupDialog({
  environmentId,
  label,
  suppressed,
  settled,
  onSettled,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly suppressed: boolean;
  readonly settled: boolean;
  readonly onSettled: (environmentId: EnvironmentId) => void;
  readonly children?: ReactNode;
}) {
  const setup = useBeaconSetup(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records completed startup for this environment across navigation and reconnects
  useEffect(() => {
    if (setup.ready && !settled) onSettled(environmentId);
  }, [setup.ready, settled, onSettled, environmentId]);
  const open = beaconStartupOpen({
    eligible: setup.permitted,
    suppressed,
    settled,
    ready: setup.ready,
    checking: setup.query.isPending && setup.status?.phase !== "signing-in",
    resolved: setup.status !== null || setup.query.error !== null || setup.error !== null,
  });
  const restoring =
    (setup.query.isPending && setup.status?.phase !== "signing-in") ||
    (setup.status === null && setup.query.error === null && setup.error === null);
  if (!settled && !suppressed && restoring) {
    return (
      <main className="flex h-dvh items-center justify-center bg-background" aria-busy="true">
        <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
          <Spinner size="md" />
          <T>Restoring your Beacon account and activating models...</T>
        </div>
      </main>
    );
  }
  return (
    <>
      {children}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) onSettled(environmentId);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Beacon account</T>
            </DialogTitle>
            <DialogDescription>
              <Var>{label}</Var>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <BeaconSetupContent setup={setup} startup />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => onSettled(environmentId)}>
              <T>Continue</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
