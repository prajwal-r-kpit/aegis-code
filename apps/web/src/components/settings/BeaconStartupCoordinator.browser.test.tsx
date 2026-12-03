import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { BeaconStartupCoordinator } from "./BeaconStartupCoordinator";
import { useBeaconSetup } from "./BeaconSettings";
import { useEnvironments } from "../../state/environments";

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: vi.fn(),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    beaconStatus: { permissionAtom: () => null },
    configValueAtom: () => null,
  },
}));
vi.mock("../../composerDraftStore", () => ({ useComposerDraftStore: () => null }));
vi.mock("../../hooks/useShownThreadRouteTarget", () => ({
  useShownThreadRouteTarget: () => ({ shownTarget: null, modalOpen: false }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: vi.fn(),
  usePrimaryEnvironmentId: () => "local",
}));
vi.mock("./BeaconSettings", () => ({ useBeaconSetup: vi.fn(), BeaconSetupContent: () => null }));

function setup() {
  vi.mocked(useAtomValue).mockReturnValue(true);
  vi.mocked(useBeaconSetup).mockClear();
  const environmentId = EnvironmentId.make("local");
  vi.mocked(useEnvironments).mockReturnValue({
    environments: [
      { environmentId, label: "Local", connection: { phase: "connected" }, serverConfig: {} },
    ],
  } as ReturnType<typeof useEnvironments>);
  vi.mocked(useBeaconSetup).mockReturnValue({ permitted: true, ready: false } as ReturnType<
    typeof useBeaconSetup
  >);
}

it("starts setup without Settings and closes when the published catalog is ready", async () => {
  setup();
  await using screen = await render(<BeaconStartupCoordinator enabled />);
  await expect.element(screen.getByRole("dialog")).toBeInTheDocument();
  expect(useBeaconSetup).toHaveBeenCalledWith("local");
  vi.mocked(useBeaconSetup).mockReturnValue({ permitted: true, ready: true } as ReturnType<
    typeof useBeaconSetup
  >);
  await screen.rerender(<BeaconStartupCoordinator enabled />);
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
  vi.mocked(useBeaconSetup).mockReturnValue({ permitted: true, ready: false } as ReturnType<
    typeof useBeaconSetup
  >);
  await screen.rerender(<BeaconStartupCoordinator enabled />);
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});

it("does not mount setup before connection or without provider permission", async () => {
  setup();
  const environmentId = EnvironmentId.make("local");
  vi.mocked(useEnvironments).mockReturnValue({
    environments: [
      { environmentId, label: "Local", connection: { phase: "connecting" }, serverConfig: null },
    ],
  } as ReturnType<typeof useEnvironments>);
  await using screen = await render(<BeaconStartupCoordinator enabled />);
  expect(useBeaconSetup).not.toHaveBeenCalled();
  setup();
  vi.mocked(useAtomValue).mockReturnValue(false);
  await screen.rerender(<BeaconStartupCoordinator enabled />);
  expect(useBeaconSetup).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});

it("lets the user continue with other providers without reopening on rerender", async () => {
  setup();
  await using screen = await render(<BeaconStartupCoordinator enabled />);
  await screen.getByRole("button", { name: "Continue", exact: true }).click();
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
  await screen.rerender(<BeaconStartupCoordinator enabled />);
  await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
});
