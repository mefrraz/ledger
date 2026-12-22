import { describe, expect, it } from "vitest";
import {
  SYSTEM_ACTOR,
  assertCanAccessWorker,
  canAccessWorker,
  isAdminRole,
  requireAdmin,
  requireAdminUser,
  requireRead,
  requireUserActor,
  requireWrite,
  type Actor,
} from "@/lib/backend/authz";
import { ForbiddenError, UnauthenticatedError } from "@/lib/backend/errors";

const worker: Actor = { kind: "user", userId: "11111111-1111-4111-8111-111111111111", role: "worker" };
const hr: Actor = { kind: "user", userId: "22222222-2222-4222-8222-222222222222", role: "hr" };
const admin: Actor = { kind: "user", userId: "33333333-3333-4333-8333-333333333333", role: "admin" };
const readKey: Actor = { kind: "apiKey", role: "read" };
const adminKey: Actor = { kind: "apiKey", role: "admin" };
const OTHER_ID = "44444444-4444-4444-8444-444444444444";

describe("autorização (worker / hr / admin / API key / system)", () => {
  it("isAdminRole: admin e hr", () => {
    expect(isAdminRole("admin")).toBe(true);
    expect(isAdminRole("hr")).toBe(true);
    expect(isAdminRole("worker")).toBe(false);
    expect(isAdminRole(null)).toBe(false);
  });

  it("requireUserActor exige sessão de utilizador e rejeita API key/system", () => {
    expect(requireUserActor(worker)).toBe(worker);
    expect(() => requireUserActor(null)).toThrow(UnauthenticatedError);
    expect(() => requireUserActor(readKey)).toThrow(ForbiddenError);
    expect(() => requireUserActor(SYSTEM_ACTOR)).toThrow(ForbiddenError);
  });

  it("requireRead exige autenticação", () => {
    expect(requireRead(worker)).toBe(worker);
    expect(requireRead(readKey)).toBe(readKey);
    expect(() => requireRead(null)).toThrow(UnauthenticatedError);
  });

  it("requireWrite: worker negado; hr/admin/apiKey admin/system permitidos; API key read negada", () => {
    expect(() => requireWrite(worker)).toThrow(ForbiddenError);
    expect(requireWrite(hr)).toBe(hr);
    expect(requireWrite(admin)).toBe(admin);
    expect(requireWrite(adminKey)).toBe(adminKey);
    expect(requireWrite(SYSTEM_ACTOR)).toBe(SYSTEM_ACTOR);
    expect(() => requireWrite(readKey)).toThrow(ForbiddenError);
    expect(() => requireWrite(null)).toThrow(UnauthenticatedError);
  });

  it("requireAdmin: hr/admin, API key admin, system; worker e read key negados", () => {
    expect(requireAdmin(hr)).toBe(hr);
    expect(requireAdmin(admin)).toBe(admin);
    expect(requireAdmin(adminKey)).toBe(adminKey);
    expect(requireAdmin(SYSTEM_ACTOR)).toBe(SYSTEM_ACTOR);
    expect(() => requireAdmin(worker)).toThrow(ForbiddenError);
    expect(() => requireAdmin(readKey)).toThrow(ForbiddenError);
    expect(() => requireAdmin(null)).toThrow(UnauthenticatedError);
    // API key admin pode ser excluída quando a opção é false.
    expect(() => requireAdmin(adminKey, { allowApiKeyAdmin: false })).toThrow(ForbiddenError);
  });

  it("requireAdminUser: gestão de utilizadores/chaves só com sessão hr/admin ou system", () => {
    expect(requireAdminUser(admin)).toBe(admin);
    expect(requireAdminUser(hr)).toBe(hr);
    expect(requireAdminUser(SYSTEM_ACTOR)).toBe(SYSTEM_ACTOR);
    expect(() => requireAdminUser(adminKey)).toThrow(ForbiddenError);
    expect(requireAdminUser(adminKey, { allowApiKeyAdmin: true })).toBe(adminKey);
    expect(() => requireAdminUser(readKey, { allowApiKeyAdmin: true })).toThrow(ForbiddenError);
    expect(() => requireAdminUser(worker)).toThrow(ForbiddenError);
  });

  it("canAccessWorker: worker só o próprio; hr/admin/API key/system tudo", () => {
    expect(canAccessWorker(worker, worker.userId as string)).toBe(true);
    expect(canAccessWorker(worker, OTHER_ID)).toBe(false);
    expect(canAccessWorker(hr, OTHER_ID)).toBe(true);
    expect(canAccessWorker(admin, OTHER_ID)).toBe(true);
    expect(canAccessWorker(readKey, OTHER_ID)).toBe(true);
    expect(canAccessWorker(SYSTEM_ACTOR, OTHER_ID)).toBe(true);
    expect(() => assertCanAccessWorker(worker, OTHER_ID)).toThrow(ForbiddenError);
    expect(() => assertCanAccessWorker(worker, worker.userId as string)).not.toThrow();
  });
});
