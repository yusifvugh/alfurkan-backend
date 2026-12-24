import { describe, it, expect } from "vitest";
import { makeAppHandler } from "../src/routes/handlers.js";
import { membershipPath } from "../src/services/membershipService.js";
import {
  FakeTokenVerifier,
  verifiedToken,
  makeConfig,
  makeDeps,
  call,
  authHeaders,
} from "./fakes.js";

const DEV = "yusifvugh@gmail.com";

function depsWith(email: string, emailVerified: boolean, uid = "dev-uid") {
  return makeDeps({
    config: makeConfig({ DEVELOPER_GOOGLE_EMAIL: DEV }),
    tokenVerifier: new FakeTokenVerifier(
      new Map([["google-token", verifiedToken({ uid, email, emailVerified })]]),
    ),
  });
}

describe("developer Google login (POST /admin/auth/google)", () => {
  it("provisions owner membership for the allow-listed developer Gmail", async () => {
    const deps = depsWith(DEV, true);
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "POST",
      url: "/admin/auth/google",
      headers: authHeaders("google-token"),
      body: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { roleTemplate: string; status: string; email: string };
    expect(body.roleTemplate).toBe("owner");
    expect(body.status).toBe("active");
    expect(body.email).toBe(DEV);
    const stored = await deps.store.get(membershipPath("dev-uid"));
    expect(stored).toMatchObject({ roleTemplate: "owner", status: "active" });

    // The same Bearer session now passes an active_admin route.
    const me = await call(handler, {
      method: "GET",
      url: "/admin/me",
      headers: authHeaders("google-token"),
    });
    expect(me.statusCode).toBe(200);
  });

  it("rejects any other Google account and creates no membership", async () => {
    const deps = depsWith("someone.else@gmail.com", true, "other-uid");
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "POST",
      url: "/admin/auth/google",
      headers: authHeaders("google-token"),
      body: {},
    });
    expect(res.statusCode).toBe(403);
    expect(await deps.store.get(membershipPath("other-uid"))).toBeNull();
  });

  it("rejects the developer email when it is not verified", async () => {
    const deps = depsWith(DEV, false);
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "POST",
      url: "/admin/auth/google",
      headers: authHeaders("google-token"),
      body: {},
    });
    expect(res.statusCode).toBe(403);
    expect(await deps.store.get(membershipPath("dev-uid"))).toBeNull();
  });

  it("Bearer developer session can use dashboard_token routes by membership", async () => {
    const deps = depsWith(DEV, true);
    const handler = makeAppHandler(deps);
    await call(handler, {
      method: "POST",
      url: "/admin/auth/google",
      headers: authHeaders("google-token"),
      body: {},
    });
    const stats = await call(handler, {
      method: "GET",
      url: "/admin-panel/overview",
      headers: authHeaders("google-token"),
    });
    expect(stats.statusCode).toBe(200);
  });

  it("publishes only public web config (no secrets) at public-config", async () => {
    const deps = makeDeps({ config: makeConfig({ DEVELOPER_GOOGLE_EMAIL: DEV }) });
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "GET",
      url: "/admin-panel/public-config",
      headers: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.body as { developerEmail: string; firebaseWeb: Record<string, string> };
    expect(body.developerEmail).toBe(DEV);
    expect(Object.keys(body.firebaseWeb).sort()).toEqual([
      "apiKey",
      "appId",
      "authDomain",
    ]);
  });

  it("is disabled when DEVELOPER_GOOGLE_EMAIL is not configured", async () => {
    const deps = makeDeps({
      tokenVerifier: new FakeTokenVerifier(
        new Map([
          [
            "google-token",
            verifiedToken({ uid: "dev-uid", email: DEV, emailVerified: true }),
          ],
        ]),
      ),
    }); // config default: empty
    const handler = makeAppHandler(deps);
    const res = await call(handler, {
      method: "POST",
      url: "/admin/auth/google",
      headers: authHeaders("google-token"),
      body: {},
    });
    // Even the right person cannot bootstrap when the allow-list is unset.
    expect(res.statusCode).toBe(403);
    expect(await deps.store.get(membershipPath("dev-uid"))).toBeNull();
  });

  it("never resurrects a suspended owner membership", async () => {
    const deps = depsWith(DEV, true);
    const handler = makeAppHandler(deps);
    await deps.store.set(membershipPath("dev-uid"), {
      uid: "dev-uid",
      status: "suspended",
      roleTemplate: "owner",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const res = await call(handler, {
      method: "POST",
      url: "/admin/auth/google",
      headers: authHeaders("google-token"),
      body: {},
    });
    expect(res.statusCode).toBe(200);
    expect((res.body as { status: string }).status).toBe("suspended");
    const stored = await deps.store.get<{ status: string }>(membershipPath("dev-uid"));
    expect(stored?.status).toBe("suspended");
    // And the suspended session still cannot use admin routes.
    const me = await call(handler, {
      method: "GET",
      url: "/admin/me",
      headers: authHeaders("google-token"),
    });
    expect(me.statusCode).toBe(403);
  });
});
