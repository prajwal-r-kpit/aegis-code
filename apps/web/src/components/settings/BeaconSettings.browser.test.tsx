import type { BeaconStatus } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { BeaconAccountStatus, BeaconModelSelection } from "./BeaconSettings";

const emptyStatus: BeaconStatus = {
  phase: "signed-out",
  authorizationUrl: null,
  expiresAt: null,
  account: null,
  clusters: [],
  models: [],
  cluster: null,
  model: null,
  message: null,
  providerInstanceId: null,
};

it("selects and refreshes a cluster without a separate model activation step", async () => {
  const status: BeaconStatus = {
    phase: "signed-in",
    authorizationUrl: null,
    expiresAt: null,
    account: "user",
    clusters: ["first", "second"],
    cluster: "first",
    model: null,
    message: null,
    providerInstanceId: null,
    models: [
      { id: "coding-id", name: "Coding", toolUse: true, imageInput: false },
      { id: "second-coding-id", name: "Second coding", toolUse: true, imageInput: false },
      { id: "chat-id", name: "Chat only", toolUse: false, imageInput: false },
    ],
  };
  const onCluster = vi.fn();
  await using screen = await render(
    <BeaconModelSelection status={status} disabled={false} onCluster={onCluster} />,
  );
  await expect
    .element(screen.getByRole("combobox", { name: "Beacon model" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Use model", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Coding · coding-id", { exact: true })).toBeInTheDocument();
  await expect
    .element(screen.getByText("Second coding · second-coding-id", { exact: true }))
    .toBeInTheDocument();
  await expect
    .element(screen.getByText("Chat only · chat-id", { exact: true }))
    .not.toBeInTheDocument();
  expect(onCluster).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Refresh models" }).click();
  expect(onCluster).toHaveBeenCalledExactlyOnceWith("first");
  await screen.getByRole("combobox", { name: "Beacon cluster" }).click();
  await page.getByRole("option", { name: "second", exact: true }).click();
  expect(onCluster).toHaveBeenCalledTimes(2);
  expect(onCluster).toHaveBeenLastCalledWith("second");
  await screen.rerender(
    <BeaconModelSelection
      status={{ ...status, cluster: "second", models: [] }}
      disabled={false}
      onCluster={onCluster}
    />,
  );
  await expect
    .element(screen.getByText("No tool-use models are available in this cluster."))
    .toBeInTheDocument();
  await expect
    .element(screen.getByText("Coding · coding-id", { exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Refresh models" }).click();
  expect(onCluster).toHaveBeenCalledTimes(3);
  expect(onCluster).toHaveBeenLastCalledWith("second");
  await screen.rerender(
    <BeaconModelSelection
      status={{ ...status, cluster: "second", models: [] }}
      disabled
      onCluster={onCluster}
    />,
  );
  await expect.element(screen.getByRole("combobox", { name: "Beacon cluster" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Refresh models" })).toBeDisabled();
});

it("gates another session's sign-in controls and exposes cancellation only to the owner", async () => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  const status: BeaconStatus = { ...emptyStatus, phase: "signing-in" };
  await using screen = await render(
    <BeaconAccountStatus status={status} disabled={false} checkedAt={0} {...actions} />,
  );
  await expect.element(screen.getByText(/another session/)).toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Cancel sign-in" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Reopen sign-in" })).toBeDisabled();
  await screen.rerender(
    <BeaconAccountStatus
      status={{
        ...status,
        authorizationUrl: "https://gpt.kpit.com/beacon-cli-auth/api/auth",
        expiresAt: "1970-01-01T00:00:01.000Z",
      }}
      disabled={false}
      checkedAt={2_000}
      {...actions}
    />,
  );
  await expect.element(screen.getByText(/Sign-in expired/)).toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Reopen sign-in" })).toBeDisabled();
  await screen.getByRole("button", { name: "Cancel sign-in" }).click();
  expect(actions.onCancel).toHaveBeenCalledOnce();
});

it("keeps sign-in and sign-out read-only while status remains visible", async () => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  await using screen = await render(
    <BeaconAccountStatus status={emptyStatus} disabled checkedAt={0} {...actions} />,
  );
  await expect.element(screen.getByRole("button", { name: "Sign in to Beacon" })).toBeDisabled();
  await screen.rerender(
    <BeaconAccountStatus
      status={{ ...emptyStatus, phase: "signed-in", account: "user" }}
      disabled
      checkedAt={0}
      {...actions}
    />,
  );
  await expect.element(screen.getByText("Signed in as user.")).toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Sign out of Beacon" })).toBeDisabled();
});

it("keeps onboarding model setup automatic and exposes manual recovery only when needed", async () => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  const status: BeaconStatus = {
    ...emptyStatus,
    phase: "signed-in",
    account: "user",
    clusters: ["AD-IDE"],
    cluster: "AD-IDE",
  };
  await using screen = await render(
    <BeaconAccountStatus
      status={status}
      disabled
      checkedAt={0}
      startup
      configuring
      ready={false}
      {...actions}
    />,
  );
  await expect
    .element(screen.getByRole("combobox", { name: "Beacon cluster" }))
    .not.toBeInTheDocument();
  await screen.rerender(
    <BeaconAccountStatus
      status={status}
      disabled={false}
      checkedAt={0}
      startup
      ready
      {...actions}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Refresh models" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Beacon is enabled and ready to use in chat."))
    .toBeInTheDocument();
  await screen.rerender(
    <BeaconAccountStatus
      status={{ ...status, phase: "error" }}
      disabled={false}
      checkedAt={0}
      startup
      ready={false}
      {...actions}
    />,
  );
  await expect.element(screen.getByRole("combobox", { name: "Beacon cluster" })).toBeEnabled();
  await screen.getByRole("button", { name: "Refresh models" }).click();
  expect(actions.onCluster).toHaveBeenCalledExactlyOnceWith("AD-IDE");
});

it("keeps authenticated relay failures retryable without a new sign-in", async () => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  const status: BeaconStatus = {
    ...emptyStatus,
    phase: "error",
    account: "user",
    clusters: ["first"],
    cluster: "first",
    model: "coding-id",
    message: "Beacon provider could not be started. Select a model to retry.",
    models: [{ id: "coding-id", name: "Coding", toolUse: true, imageInput: false }],
  };
  await using screen = await render(
    <BeaconAccountStatus status={status} disabled={false} checkedAt={0} {...actions} />,
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Beacon is unavailable. Refresh status and try again.");
  await expect.element(screen.getByText("Signed in as user.")).toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Sign in to Beacon" }))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Beacon is enabled and ready to use in chat."))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Refresh models" }).click();
  expect(actions.onCluster).toHaveBeenCalledWith("first");
  await expect
    .element(screen.getByRole("button", { name: "Use model", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Sign out of Beacon" }).click();
  expect(actions.onSignOut).toHaveBeenCalledOnce();
});

it("shows safe discovery diagnostics while keeping the signed-in cluster selector available", async () => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  const status: BeaconStatus = {
    ...emptyStatus,
    phase: "signed-in",
    account: "user",
    clusters: ["first"],
    message: "Beacon discovery failed: gateway origin or URL was rejected.",
  };
  await using screen = await render(
    <BeaconAccountStatus status={status} disabled={false} checkedAt={0} {...actions} />,
  );
  await expect
    .element(screen.getByText("Beacon discovery failed: gateway origin or URL was rejected."))
    .toBeInTheDocument();
  await expect.element(screen.getByRole("combobox", { name: "Beacon cluster" })).toBeEnabled();
  await expect
    .element(screen.getByRole("button", { name: "Sign in to Beacon" }))
    .not.toBeInTheDocument();
});

it.each([
  "Beacon account could not be verified. Refresh status to retry.",
  "Beacon startup could not be completed. Refresh status to retry.",
])("keeps temporary verification or startup failures retryable: %s", async (message) => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  await using screen = await render(
    <BeaconAccountStatus
      status={{
        ...emptyStatus,
        phase: "error",
        message,
      }}
      disabled={false}
      checkedAt={0}
      {...actions}
    />,
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Beacon is unavailable. Refresh status and try again.");
  await expect
    .element(screen.getByRole("button", { name: "Sign in to Beacon" }))
    .not.toBeInTheDocument();
});

it("offers sign-in retry after unauthenticated failures without rendering unknown server messages", async () => {
  const actions = {
    onSignIn: vi.fn(),
    onReopen: vi.fn(),
    onCancel: vi.fn(),
    onSignOut: vi.fn(),
    onCluster: vi.fn(),
  };
  await using screen = await render(
    <BeaconAccountStatus
      status={{ ...emptyStatus, phase: "error", message: "unexpected upstream detail" }}
      disabled={false}
      checkedAt={0}
      {...actions}
    />,
  );
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Beacon is unavailable. Refresh status and try again.");
  await expect.element(screen.getByText("unexpected upstream detail")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Sign in to Beacon" }).click();
  expect(actions.onSignIn).toHaveBeenCalledOnce();
});
