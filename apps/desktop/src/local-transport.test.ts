import { test, expect } from "bun:test";
import {
  createEndpoint,
  listenLocal,
  localFetch,
  APP_ORIGIN,
  isAppUrl,
} from "./local-transport";

test("local IPC streams binary uploads, responses and cancellation without TCP", async () => {
  const endpoint = createEndpoint();
  let cancelled!: () => void;
  const stopped = new Promise<void>((resolve) => {
    cancelled = resolve;
  });
  const server = listenLocal(endpoint, async (req) => {
    if (new URL(req.url).pathname === "/events")
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("hello"));
            req.signal.addEventListener("abort", cancelled);
          },
          cancel: cancelled,
        }),
      );
    if (req.method === "GET") return Response.json({ ok: true });
    return new Response(req.body, {
      headers: { "content-type": "application/octet-stream" },
    });
  });
  await server.ready;
  try {
    expect(
      await (await localFetch(endpoint, new Request(APP_ORIGIN))).json(),
    ).toEqual({ ok: true });
    const data = crypto.getRandomValues(new Uint8Array(65536));
    const large = new Uint8Array(1024 * 1024);
    for (let i = 0; i < large.length; i += data.length) large.set(data, i);
    const res = await localFetch(
      endpoint,
      new Request(APP_ORIGIN + "/upload", { method: "POST", body: large }),
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(large);
    const events = await localFetch(
      endpoint,
      new Request(APP_ORIGIN + "/events"),
    );
    const reader = events.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("hello");
    await reader.cancel();
    await stopped;
    await expect(
      localFetch({ ...endpoint, token: "bad" }, new Request(APP_ORIGIN)),
    ).rejects.toThrow();
  } finally {
    server.stop();
    endpoint.dispose();
  }
});
test("desktop URL guard validates authority rather than opaque Node origin", () => {
  expect(isAppUrl(APP_ORIGIN + "/")).toBe(true);
  for (const url of [
    "file:///tmp/x",
    "metahub-app://evil/",
    "metahub-app://user@desktop/",
    "https://desktop/",
  ])
    expect(isAppUrl(url)).toBe(false);
});
