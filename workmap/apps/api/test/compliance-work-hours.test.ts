/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import test from "node:test";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import {
  ComplianceService,
  nextPolicyVersion,
} from "../src/modules/compliance/compliance.service.js";
import { TrackingV2PolicyService } from "../src/modules/devices/tracking-v2-policy.service.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const POLICY_ID = "22222222-2222-4222-8222-222222222222";

test("extending hours versions the notice without copying its receipt or changing the old schedule", async () => {
  const prisma = new OpenRuntimePrisma();
  const service = new ComplianceService(prisma as any);
  const old = await prisma.monitoringPolicy.findFirst();
  const result = await service.updatePolicyWorkHours(
    context("OWNER"),
    POLICY_ID,
    { workdayStart: "08:00", workdayEnd: "23:00", confirmNewVersion: true },
  );

  assert.notEqual(result.id, old.id);
  assert.equal(result.policyVersion, "v2");
  assert.equal(result.workdayStart, "08:00");
  for (const key of ["name", "companyId", "workdayEnd", "workHoursOnly", "scheduleTimeZone",
    "collectAppUsage", "collectWebsiteDomain", "collectOpenRuntime", "collectDomainOpenRuntime",
    "retentionDays", "employeeCanViewOwnData"] as const) assert.equal(result[key], old[key]);
  assert.deepEqual(await prisma.monitoringPolicy.findFirst(), old);
  assert.deepEqual(prisma.acknowledgements, [{ monitoringPolicyId: POLICY_ID }]);
});

test("neither client can obtain an extended lease using a receipt for the previous policy", async () => {
  const prisma = new OpenRuntimePrisma();
  const updated = await new ComplianceService(prisma as any).updatePolicyWorkHours(
    context("OWNER"), POLICY_ID,
    { workdayStart: "08:00", workdayEnd: "23:00", confirmNewVersion: true },
  );
  for (const clientType of ["DESKTOP_AGENT", "BROWSER_EXTENSION"] as const) {
    const device = {
      ...context("EMPLOYEE"), clientType, deviceId: "device", credentialId: "credential",
      workstationId: "workstation", protocolActivatedAt: new Date(),
      browserName: clientType === "BROWSER_EXTENSION" ? "EDGE" as const : null,
    };
    let receipt = POLICY_ID;
    const tracking = new TrackingV2PolicyService({
      device: { findFirst: async () => device },
      monitoringPolicy: { findFirst: async () => updated },
      policyAcknowledgement: { findUnique: async ({ where }: any) =>
        where.userId_monitoringPolicyId.monitoringPolicyId === receipt ? { acknowledgedAt: new Date() } : null },
      devicePolicyLease: {
        findFirst: async () => null,
        create: async ({ data }: any) => ({ ...data, id: "new-lease" }),
      },
    } as any);
    const waiting = await tracking.getTrackingPolicy(device);
    assert.equal(waiting.acknowledgementState, "REQUIRED");
    assert.equal(waiting.policyLeaseId, null);
    assert.deepEqual(waiting.allowedUtcWindows, []);
    receipt = updated.id;
    const ready = await tracking.getTrackingPolicy(device);
    assert.equal(ready.acknowledgementState, "ACKNOWLEDGED");
    assert.equal(ready.policyLeaseId, "new-lease");
    assert.ok(ready.allowedUtcWindows.length > 0);
  }
});

test("an earlier end only changes the cutoff and audits it alongside the write", async () => {
  const base = new OpenRuntimePrisma();
  const policy = { ...await base.monitoringPolicy.findFirst(), policyVersion: "v3", workdayEnd: "21:33" };
  const audit: any[] = [];
  let count = 1;
  const service = new ComplianceService({
    monitoringPolicy: { findFirst: async () => ({ ...policy }) },
    $transaction: async (run: any) => run({
      monitoringPolicy: { updateMany: async ({ where, data }: any) => {
        assert.equal(where.companyId, COMPANY_ID);
        assert.equal(where.id, POLICY_ID);
        assert.equal(where.workdayStart, policy.workdayStart);
        assert.equal(where.workdayEnd, policy.workdayEnd);
        assert.deepEqual(data, { workdayEnd: "17:30" });
        return { count };
      } },
      auditLog: { create: async ({ data }: any) => audit.push(data) },
    }),
  } as any);
  const change = { workdayStart: "09:00", workdayEnd: "17:30", previousWorkdayEnd: "21:33", confirmEarlierEnd: true };
  const save = (input: unknown) => service.updatePolicyWorkHours(context("OWNER"), POLICY_ID, input);
  await assert.rejects(save({ ...change, previousWorkdayEnd: "20:00" }), ConflictException);
  await assert.rejects(save({ ...change, confirmNewVersion: true }), BadRequestException);
  await assert.rejects(save({ ...change, confirmEarlierEnd: false, confirmNewVersion: true }), BadRequestException);
  await assert.rejects(save({ ...change, workdayStart: "08:00" }), BadRequestException);
  await assert.rejects(save({ ...change, workdayEnd: "22:00" }), BadRequestException);
  await assert.rejects(service.updatePolicyWorkHours(context("EMPLOYEE"), POLICY_ID, change), ForbiddenException);
  count = 0;
  await assert.rejects(save(change), ConflictException);
  assert.equal(audit.length, 0);
  count = 1;
  assert.deepEqual(await save(change), { ...policy, workdayEnd: "17:30" });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].resourceId, POLICY_ID);
  assert.equal(audit[0].metadata.previousWorkdayEnd, "21:33");
  assert.equal(audit[0].metadata.workdayEnd, "17:30");
});

test("saving identical hours is a no-op; expanding requires an explicit publication decision", async () => {
  const prisma = new CompliancePrisma();
  const service = new ComplianceService(prisma as any);
  const same = await service.updatePolicyWorkHours(context("OWNER"), POLICY_ID, {
    workdayStart: "09:00", workdayEnd: "17:00",
  });
  assert.equal(same.id, POLICY_ID);
  await assert.rejects(service.updatePolicyWorkHours(context("OWNER"), POLICY_ID, {
    workdayStart: "09:00", workdayEnd: "23:00",
  }), BadRequestException);
  assert.equal(prisma.lastUpdate, null);
});

test("employees cannot change monitoring work hours", async () => {
  const service = new ComplianceService(new CompliancePrisma() as any);

  await assert.rejects(
    service.updatePolicyWorkHours(
      context("EMPLOYEE"),
      POLICY_ID,
      { workdayStart: "09:00", workdayEnd: "23:00" },
    ),
    ForbiddenException,
  );
});

test("a policy administrator cannot change another tenant's policy", async () => {
  const service = new ComplianceService(new CompliancePrisma() as any);

  await assert.rejects(
    service.updatePolicyWorkHours(
      {
        ...context("OWNER"),
        companyId: "44444444-4444-4444-8444-444444444444",
      },
      POLICY_ID,
      { workdayStart: "09:00", workdayEnd: "23:00" },
    ),
    NotFoundException,
  );
});

test("a superseded policy cannot be edited through the active work-hours route", async () => {
  const service = new ComplianceService(new CompliancePrisma() as any);

  await assert.rejects(
    service.updatePolicyWorkHours(
      context("OWNER"),
      "55555555-5555-4555-8555-555555555555",
      { workdayStart: "09:00", workdayEnd: "23:00" },
    ),
    NotFoundException,
  );
});

test("work hours reject invalid and overnight ranges", async () => {
  const service = new ComplianceService(new CompliancePrisma() as any);

  await assert.rejects(
    service.updatePolicyWorkHours(
      context("OWNER"),
      POLICY_ID,
      { workdayStart: "09:00", workdayEnd: "09:00" },
    ),
    BadRequestException,
  );
  await assert.rejects(
    service.updatePolicyWorkHours(
      context("OWNER"),
      POLICY_ID,
      { workdayStart: "9am", workdayEnd: "23:00" },
    ),
    BadRequestException,
  );
});

test("an in-place work-hours update cannot narrow an already issued policy lease", async () => {
  const prisma = new CompliancePrisma();
  const service = new ComplianceService(prisma as any);

  await assert.rejects(
    service.updatePolicyWorkHours(
      context("OWNER"),
      POLICY_ID,
      { workdayStart: "10:00", workdayEnd: "17:00", confirmNewVersion: true },
    ),
    BadRequestException,
  );
  assert.equal(prisma.lastUpdate, null);
});

test("enabling open/runtime creates a new policy version that requires a new acknowledgement", async () => {
  const prisma = new OpenRuntimePrisma();
  const service = new ComplianceService(prisma as any);

  const result = await service.enableOpenRuntimeCollection(
    context("OWNER"),
    POLICY_ID,
  );

  assert.equal(result.id, "55555555-5555-4555-8555-555555555555");
  assert.equal(result.policyVersion, "v2");
  assert.equal(result.collectOpenRuntime, true);
  assert.equal(result.workdayEnd, "23:00", "the authorised test schedule is copied");
  assert.equal(
    prisma.acknowledgements.some(
      (item) => item.monitoringPolicyId === result.id,
    ),
    false,
    "acknowledgements remain bound to the prior policy id",
  );
});

test("enabling Browser Domain runtime creates a separate policy version", async () => {
  const prisma = new OpenRuntimePrisma();
  const service = new ComplianceService(prisma as any);

  const result = await service.enableDomainOpenRuntimeCollection(
    context("OWNER"),
    POLICY_ID,
  );

  assert.equal(result.policyVersion, "v2");
  assert.equal(result.collectDomainOpenRuntime, true);
  assert.equal(
    result.collectOpenRuntime,
    false,
    "the Browser policy does not reuse the Desktop App runtime flag",
  );
  assert.equal(result.collectWebsiteDomain, true);
});

test("policy version generation advances numeric versions without reusing an id", () => {
  assert.equal(nextPolicyVersion(["v1", "v2", "custom"]), "v3");
});

function context(role: "OWNER" | "EMPLOYEE") {
  return {
    companyId: COMPANY_ID,
    userId: "33333333-3333-4333-8333-333333333333",
    role,
  } as const;
}

class CompliancePrisma {
  lastUpdate: { workdayStart: string; workdayEnd: string } | null = null;
  private policy = {
    id: POLICY_ID,
    policyVersion: "v1",
    workHoursOnly: true,
    workdayStart: "09:00",
    workdayEnd: "17:00",
    scheduleTimeZone: "Australia/Adelaide",
  };

  monitoringPolicy = {
    findFirst: async (input: { where: { companyId?: string } }) =>
      input.where.companyId === COMPANY_ID
        ? { ...this.policy }
        : null,
    update: async (input: {
      where: { id: string };
      data: { workdayStart: string; workdayEnd: string };
    }) => {
      this.lastUpdate = { ...input.data };
      this.policy = { ...this.policy, ...input.data };
      return { ...this.policy };
    },
  };
}

class OpenRuntimePrisma {
  acknowledgements = [{ monitoringPolicyId: POLICY_ID }];
  private readonly policy = {
    id: POLICY_ID,
    companyId: COMPANY_ID,
    name: "Transparent activity policy",
    collectAppUsage: true,
    collectOpenRuntime: false,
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
    policyVersion: "v1",
    activeFrom: new Date("2026-07-20T00:00:00.000Z"),
  };

  monitoringPolicy = {
    findFirst: async () => ({ ...this.policy }),
    findMany: async () => [{ policyVersion: "v1" }],
    create: async ({ data }: any) => ({
      id: "55555555-5555-4555-8555-555555555555",
      ...data,
    }),
  };
}
