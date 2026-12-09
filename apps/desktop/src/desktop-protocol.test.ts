import { test, expect } from "bun:test";
import { desktopProtocol } from "./desktop-protocol";
import { APP_ORIGIN, INTERNAL_ORIGIN } from "./local-transport";
test("protocol rejects foreign origins and unknown authorities before forwarding", async () => {
  let calls = 0;
  const handle = desktopProtocol(
    async () => {
      calls++;
      return new Response("ok");
    },
    async () => new Response("asset"),
  );
  for (const request of [
    new Request("metahub-app://other/"),
    new Request(APP_ORIGIN + "/api/document", {
      headers: { origin: "https://evil.test" },
    }),
    new Request(APP_ORIGIN + "/api/document", {
      headers: { "sec-fetch-site": "cross-site" },
    }),
  ])
    expect((await handle(request)).status).toBe(403);
  expect(calls).toBe(0);
  expect(
    await (
      await handle(new Request(APP_ORIGIN + "/_desktop/file-editor.html"))
    ).text(),
  ).toBe("asset");
  expect(calls).toBe(0);
});
test("protocol preserves range and response status, remaps internal redirects and classifies disconnection", async () => {
  const handle = desktopProtocol(
    async (request) => {
      expect(request.headers.get("range")).toBe("bytes=1-3");
      expect(request.headers.get("x-request-id")).toBeTruthy();
      return new Response("abc", {
        status: 206,
        headers: { "content-range": "bytes 1-3/8" },
      });
    },
    async () => new Response(),
  );
  const response = await handle(
    new Request(APP_ORIGIN + "/blob/x", { headers: { range: "bytes=1-3" } }),
  );
  expect(response.status).toBe(206);
  expect(response.headers.get("content-range")).toBe("bytes 1-3/8");
  expect(await response.text()).toBe("abc");
  const redirect = desktopProtocol(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: INTERNAL_ORIGIN + "/sites/x/" },
      }),
    async () => new Response(),
  );
  expect(
    (await redirect(new Request(APP_ORIGIN + "/sites/x"))).headers.get(
      "location",
    ),
  ).toBe(APP_ORIGIN + "/sites/x/");
  const failed = desktopProtocol(
    async () => {
      throw new Error("secret token");
    },
    async () => new Response(),
  );
  const error = await failed(new Request(APP_ORIGIN + "/api/document"));
  expect(error.status).toBe(503);
  expect(await error.text()).not.toContain("secret token");
});
