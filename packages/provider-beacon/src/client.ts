import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { BeaconSettings } from "./settings.ts";

export const beaconClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("beacon"),
  label: "Beacon",
  settingsSchema: BeaconSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [{ d: "M12 2 2 22h20L12 2Zm0 6 6 12H6l6-12Z", fillRule: "evenodd" }],
  },
});
