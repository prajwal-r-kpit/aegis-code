import type { BeaconStatus } from "@t3tools/contracts";

export function beaconShouldPoll(status: BeaconStatus, now: number, startedAt: number): boolean {
  if (
    status.phase !== "signing-in" ||
    status.authorizationUrl === null ||
    now >= startedAt + 10 * 60_000
  )
    return false;
  const expiresAt = status.expiresAt === null ? Infinity : Date.parse(status.expiresAt);
  return now < expiresAt;
}

// Only the fixed Beacon SSO endpoint may receive the environment's loopback callback.
export function isSafeBeaconAuthorizationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (
      url.origin !== "https://gpt.kpit.com" ||
      url.pathname !== "/beacon-cli-auth/api/auth" ||
      url.username ||
      url.password ||
      url.hash
    )
      return false;
    if ([...url.searchParams.keys()].join() !== "callbackUri") return false;
    const callback = new URL(url.searchParams.get("callbackUri") ?? "");
    return (
      callback.protocol === "http:" &&
      callback.hostname === "127.0.0.1" &&
      Number(callback.port) > 0 &&
      Number(callback.port) <= 65535 &&
      callback.pathname === "/auth/callback" &&
      !callback.username &&
      !callback.password &&
      !callback.hash &&
      [...callback.searchParams.keys()].join() === "state" &&
      /^[a-f0-9]{64}$/.test(callback.searchParams.get("state") ?? "")
    );
  } catch {
    return false;
  }
}
