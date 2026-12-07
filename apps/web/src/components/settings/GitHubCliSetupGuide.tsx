import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button, InlineButton } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";

const MIN_GH_VERSION = "2.81.0";
const INSTALL_GUIDE_URL = "https://github.com/cli/cli#installation";
const LINUX_INSTALL_GUIDE_URL = "https://github.com/cli/cli/blob/trunk/docs/install_linux.md";

// Debian and Ubuntu archives carry a gh too old for `auth status --json`, so use GitHub's repository.
const DEBIAN_INSTALL = [
  "sudo mkdir -p -m 755 /etc/apt/keyrings",
  "wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null",
  "sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg",
  'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null',
  "sudo apt update && sudo apt install gh -y",
].join("\n");

const INSTALL_COMMANDS: Partial<Record<ExecutionEnvironmentPlatformOs, string>> = {
  linux: DEBIAN_INSTALL,
  darwin: "brew upgrade gh || brew install gh",
  windows: "winget install --id GitHub.cli",
};

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }) {
  return (
    <InlineButton render={<a href={props.href} target="_blank" rel="noreferrer noopener" />}>
      {props.children}
      <ExternalLinkIcon aria-hidden className="size-3" />
    </InlineButton>
  );
}

function CommandBlock(props: { readonly command: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1500 });
  return (
    <div className="flex items-start gap-1 rounded-md bg-muted px-2 py-1.5">
      <pre className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-2xs text-foreground">
        {props.command}
      </pre>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt("Copy command")}
        onClick={() => copyToClipboard(props.command, undefined)}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
    </div>
  );
}

/** Steps to install and sign in to `gh` on the server host, for the server's OS. */
export function GitHubCliSetupGuide({
  os,
  rescanning,
  onRescan,
}: {
  readonly os: ExecutionEnvironmentPlatformOs;
  readonly rescanning: boolean;
  readonly onRescan: () => void;
}) {
  const installCommand = INSTALL_COMMANDS[os];
  return (
    <div className="grid gap-3">
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          <T>Set up the GitHub CLI</T>
        </p>
        <p className="text-xs text-muted-foreground">
          <T>Run these commands in a terminal on the server host.</T>
        </p>
      </div>
      <ol className="grid list-decimal gap-3 pl-4 text-xs text-muted-foreground marker:text-muted-foreground">
        <li className="grid gap-1.5">
          <span className="text-foreground">
            <T>
              Install or update <code className="font-mono">gh</code> to <Var>{MIN_GH_VERSION}</Var>{" "}
              or newer.
            </T>
          </span>
          {os === "linux" ? (
            <span>
              <T>
                Debian and Ubuntu ship an older <code className="font-mono">gh</code>, so these
                commands add GitHub&apos;s package repository. On other distributions, follow the{" "}
                <ExternalLink href={LINUX_INSTALL_GUIDE_URL}>Linux install guide</ExternalLink>.
              </T>
            </span>
          ) : null}
          {installCommand ? (
            <CommandBlock command={installCommand} />
          ) : (
            <span>
              <T>
                Follow the <ExternalLink href={INSTALL_GUIDE_URL}>install guide</ExternalLink> for
                your system.
              </T>
            </span>
          )}
        </li>
        <li className="grid gap-1.5">
          <span className="text-foreground">
            <T>Sign in. Choose GitHub.com, then log in with a web browser.</T>
          </span>
          <CommandBlock command="gh auth login" />
        </li>
        <li className="flex flex-wrap items-center gap-2">
          <span className="text-foreground">
            <T>Rescan to pick up the new sign-in.</T>
          </span>
          <Button size="xs" variant="outline" disabled={rescanning} onClick={onRescan}>
            <RefreshIcon size="sm" refreshing={rescanning} />
            <T>Rescan</T>
          </Button>
        </li>
      </ol>
    </div>
  );
}
