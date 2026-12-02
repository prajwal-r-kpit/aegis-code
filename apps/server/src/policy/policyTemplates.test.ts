import { assert, it } from "@effect/vitest";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@t3tools/shared/managedPolicyFile";

import { macosProfile, windowsAdmx, windowsAdml } from "./policyTemplates.ts";

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  const admx = windowsAdmx();
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\KPIT\\AegisCode\\${key}"`);
  }
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }
  assert.include(admx, 'prefix="aegiscode" namespace="KPIT.Policies.AegisCode"');
  assert.include(admx, '<parentCategory ref="AegisCode" />');
  assert.include(admx, '<supportedOn ref="SUPPORTED_AegisCode" />');
  assert.include(windowsAdml(), '<string id="AegisCode">Aegis Code</string>');
  assert.include(windowsAdml(), '<string id="SUPPORTED_AegisCode">');
  assert.notInclude(admx, "T3Tools");
  assert.notInclude(admx, "T3Code");
});

it("installs a device profile in the Aegis preference domain, not the upstream domain", () => {
  const result = macosProfile(
    { schemaVersion: 1, organization: "Example Corp" },
    { profile: "profile-uuid", payload: "payload-uuid" },
  );
  assert.equal(result._tag, "Valid");
  if (result._tag !== "Valid") return;
  assert.include(
    result.profile,
    "<key>PayloadType</key>\n      <string>dev.kpit.aegiscode</string>",
  );
  assert.include(result.profile, "<string>dev.kpit.aegiscode.policy.payload-uuid</string>");
  assert.include(result.profile, "<string>dev.kpit.aegiscode.policy</string>");
  assert.include(result.profile, "<key>PayloadScope</key>\n  <string>System</string>");
  assert.notInclude(result.profile, "com.t3tools.t3code");
});

it("refuses a profile for a policy with a null value, which a plist cannot hold", () => {
  const profile = macosProfile(
    {
      schemaVersion: 1,
      organization: "Example Corp",
      settings: { defaultModelSelection: { value: null, locked: true } },
    },
    { profile: "profile-uuid", payload: "payload-uuid" },
  );
  assert.deepStrictEqual(profile, {
    _tag: "Invalid",
    reason:
      "settings.defaultModelSelection is null, which a configuration profile cannot hold; deploy this policy as a file.",
  });
});
