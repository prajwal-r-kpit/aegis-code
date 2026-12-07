import type { ServerProvider } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlugIcon } from "lucide-react";
import { Badge } from "../ui/badge";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ProviderMcpServersSettings({
  providers,
}: {
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const inventories = providers.filter(
    (provider) => provider.mcpServers !== undefined || provider.mcpServersWarning !== undefined,
  );
  return (
    <SettingsSection
      id={searchableSetting("provider-mcp-servers").id}
      title={gt("MCP servers")}
      icon={<PlugIcon className="size-4" />}
    >
      <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
        <T>
          Configured MCP servers from Aegis CLI. This list does not check connections or start
          servers. Use Refresh provider status after changing your CLI configuration.
        </T>
      </p>
      {inventories.length === 0 ? (
        <div className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          <T>MCP configuration is not available. Set up Beacon and refresh provider status.</T>
        </div>
      ) : (
        inventories.map((provider) => (
          <div key={provider.instanceId}>
            <div className="px-3 pt-3 text-xs font-medium text-muted-foreground sm:px-4">
              {provider.displayName ?? provider.driver}
            </div>
            {provider.mcpServersWarning ? (
              <p role="alert" className="px-3 py-3 text-sm text-destructive sm:px-4">
                {provider.mcpServersWarning}
              </p>
            ) : provider.mcpServers?.length === 0 ? (
              <div className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
                <T>No MCP servers configured.</T>
              </div>
            ) : null}
            {provider.mcpServers?.map((server) => (
              <SettingsRow
                key={server.name}
                title={server.name}
                description={
                  server.transport === "unknown" ? gt("Unknown transport") : server.transport
                }
                status={
                  <Badge variant="outline">{server.enabled ? gt("Enabled") : gt("Disabled")}</Badge>
                }
              />
            ))}
          </div>
        ))
      )}
    </SettingsSection>
  );
}
