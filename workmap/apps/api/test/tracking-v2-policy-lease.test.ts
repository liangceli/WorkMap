import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  buildAllowedUtcWindows,
  leaseWindowSetMatchesPolicy,
} from "../src/modules/devices/tracking-v2-policy.service.js";
import {
  isInstantInsidePolicyWindowsV2,
  isIntervalInsidePolicyWindowsV2,
} from "@workmap/shared-types";

const policy = {
  scheduleTimeZone: "Australia/Adelaide",
  workHoursOnly: true,
  workdayStart: "09:00",
  workdayEnd: "17:00",
};

test("policy lease windows include Monday work hours in Australia/Adelaide", () => {
  const issuedAt = new Date("2026-07-19T08:12:19.000Z");
  const expiresAt = new Date("2026-07-20T08:12:19.000Z");
  const windows = buildAllowedUtcWindows({ issuedAt, expiresAt, ...policy });
  const mondayTenThirtyFive = Date.parse("2026-07-20T01:05:00.000Z");

  assert.ok(
    windows.some(
      (window) =>
        Date.parse(window.startsAt) <= mondayTenThirtyFive &&
        mondayTenThirtyFive < Date.parse(window.endsAt),
    ),
  );
});

test("extended Adelaide test schedule remains open until 23:00 local time", () => {
  const issuedAt = new Date("2026-07-19T08:12:19.000Z");
  const expiresAt = new Date("2026-07-20T17:12:19.000Z");
  const windows = buildAllowedUtcWindows({
    issuedAt,
    expiresAt,
    ...policy,
    workdayEnd: "23:00",
  });

  assert.ok(
    windows.some(
      (window) =>
        window.startsAt === "2026-07-19T23:30:00.000Z" &&
        window.endsAt === "2026-07-20T13:30:00.000Z",
    ),
  );
  assert.equal(
    isInstantInsidePolicyWindowsV2(
      "2026-07-20T12:45:00.000Z",
      windows,
    ),
    true,
  );
});

test("09:00–17:30 Adelaide replaces the longer window on refresh without rewriting queued evidence", () => {
  for (const [start, end] of [
    ["2026-07-19T23:30:00Z", "2026-07-20T08:00:00Z"],
    ["2026-12-17T22:30:00Z", "2026-12-18T07:00:00Z"],
  ] as const) {
    const issuedAt = new Date(Date.parse(start) - 60_000);
    const expiresAt = new Date(issuedAt.getTime() + 86_400_000);
    const earlier = { ...policy, workdayEnd: "17:30" };
    const original = { ...policy, workdayEnd: "21:33" };
    const allowedUtcWindows = buildAllowedUtcWindows({ issuedAt, expiresAt, ...original });
    const lease = { issuedAt, expiresAt, allowedUtcWindows, windowSetHash: createWindowSetHash(allowedUtcWindows) };
    const windows = buildAllowedUtcWindows({ issuedAt, expiresAt, ...earlier });
    assert.equal(leaseWindowSetMatchesPolicy(lease, original), true);
    assert.equal(leaseWindowSetMatchesPolicy(lease, earlier), false);
    assert.deepEqual(windows, [{ startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() }]);
    assert.equal(isInstantInsidePolicyWindowsV2(start, windows), true);
    assert.equal(isInstantInsidePolicyWindowsV2(end, windows), false);
    const pending = { startedAt: end, endedAt: new Date(Date.parse(end) + 1000).toISOString() };
    assert.equal(isIntervalInsidePolicyWindowsV2(pending, windows), false);
    assert.equal(isIntervalInsidePolicyWindowsV2(pending, lease.allowedUtcWindows), true);
  }
});

test("stale stored lease windows are not reused", () => {
  const issuedAt = new Date("2026-07-19T08:12:19.000Z");
  const expiresAt = new Date("2026-07-20T08:12:19.000Z");
  const expectedWindows = buildAllowedUtcWindows({ issuedAt, expiresAt, ...policy });
  const validLease = {
    issuedAt,
    expiresAt,
    allowedUtcWindows: expectedWindows,
    windowSetHash: "placeholder",
  };
  const expectedHashLease = {
    ...validLease,
    windowSetHash: createWindowSetHash(expectedWindows),
  };

  assert.equal(leaseWindowSetMatchesPolicy(expectedHashLease, policy), true);
  assert.equal(
    leaseWindowSetMatchesPolicy(
      {
        ...expectedHashLease,
        allowedUtcWindows: [
          {
            startsAt: "2026-07-19T00:00:00.000Z",
            endsAt: "2026-07-19T01:00:00.000Z",
          },
        ],
      },
      policy,
    ),
    false,
  );
});

test("current live focus can recover inside a new work window without admitting pre-window duration", () => {
  const windows = [
    {
      startsAt: "2026-07-19T23:30:00.000Z",
      endsAt: "2026-07-20T07:30:00.000Z",
    },
  ];

  assert.equal(
    isInstantInsidePolicyWindowsV2("2026-07-20T01:05:00.000Z", windows),
    true,
  );
  assert.equal(
    isIntervalInsidePolicyWindowsV2(
      {
        startedAt: "2026-07-19T08:00:00.000Z",
        endedAt: "2026-07-20T01:05:00.000Z",
      },
      windows,
    ),
    false,
  );
});

function createWindowSetHash(windows: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(windows))
    .digest("hex");
}
