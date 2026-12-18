import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  enableComplianceDomainOpenRuntime,
  enableComplianceOpenRuntime,
  updateCompliancePolicyWorkHours,
} from "../lib/api/complianceApi.js";
import { approveDevicePairing, reviewDevicePairing } from "../lib/api/devicesApi.js";

test("schedule publication and administrator approval use separate explicit confirmations", async () => {
  const originalFetch = globalThis.fetch;
  const calls: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push([new URL(String(input)).pathname, init?.method ?? "GET",
      init?.body ? JSON.parse(String(init.body)) : null]);
    return Response.json({});
  };
  try {
    const options = { baseUrl: "https://api.workmap.test", token: "test-token" };
    await updateCompliancePolicyWorkHours("policy-v1", "08:00", "18:00", options);
    await updateCompliancePolicyWorkHours("policy-v1", "09:00", "17:30", options, "21:33");
    await reviewDevicePairing("request-id", options);
    await approveDevicePairing("request-id", options);
    assert.deepEqual(calls, [
      ["/compliance/policy/policy-v1/work-hours", "PATCH",
        { workdayStart: "08:00", workdayEnd: "18:00", confirmNewVersion: true }],
      ["/compliance/policy/policy-v1/work-hours", "PATCH",
        { workdayStart: "09:00", workdayEnd: "17:30", previousWorkdayEnd: "21:33", confirmEarlierEnd: true }],
      ["/devices/pairing-codes/request-id/review", "GET", null],
      ["/devices/pairing-codes/request-id/approve", "POST", { attested: true }],
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("open/runtime enablement creates a new policy version through the compliance API", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      id: "policy-v2",
      name: "WorkMap visibility",
      collectAppUsage: true,
      collectOpenRuntime: true,
      collectDomainOpenRuntime: false,
      collectWebsiteDomain: true,
      collectFullUrl: false,
      collectScreenshots: false,
      collectKeystrokes: false,
      workHoursOnly: true,
      workdayStart: "09:00",
      workdayEnd: "23:00",
      scheduleTimeZone: "Australia/Adelaide",
      retentionDays: 90,
      employeeCanViewOwnData: true,
      policyVersion: "v2",
      activeFrom: "2026-07-21T03:00:00.000Z",
      acknowledgementRequired: true,
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await enableComplianceOpenRuntime("policy-v1", {
      baseUrl: "https://api.workmap.test",
      token: "test-token",
    });
    assert.equal(result.ok, true);
    assert.match(requestedUrl, /\/compliance\/policy\/policy-v1\/open-runtime-version$/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Browser Domain runtime uses its separate compliance policy route", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      id: "policy-v3",
      collectOpenRuntime: false,
      collectDomainOpenRuntime: true,
      acknowledgementRequired: true,
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await enableComplianceDomainOpenRuntime("policy-v2", {
      baseUrl: "https://api.workmap.test",
      token: "test-token",
    });
    assert.equal(result.ok, true);
    assert.match(
      requestedUrl,
      /\/compliance\/policy\/policy-v2\/domain-open-runtime-version$/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the new policy acknowledgement explicitly discloses open/runtime semantics", async () => {
  const source = await readFile(
    new URL("../components/compliance/PolicyAcknowledgementModal.tsx", import.meta.url),
    "utf8",
  );

  assert.match(source, /App open\/runtime for user-visible Windows windows/);
  assert.match(source, /separate from Focus active time/);
  assert.match(source, /collectOpenRuntime/);
  assert.match(source, /Browser Domain open\/runtime/);
  assert.match(source, /collectDomainOpenRuntime/);
});
