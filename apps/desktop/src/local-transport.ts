/** Private, byte-stream desktop transport. No HTTP listener or IP routing. */
import { createServer, createConnection, type Socket } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TRANSPORT_VERSION = 1;
export const APP_ORIGIN = "metahub-app://desktop";
export const INTERNAL_ORIGIN = "http://127.0.0.1:1";
const LIMIT = 64 * 1024;
const META = 0,
  DATA = 1,
  END = 2;
function headerPairs(headers: Headers): [string, string][] {
  const pairs: [string, string][] = [];
  headers.forEach((value, key) => pairs.push([key, value]));
  return pairs;
}
export interface Endpoint {
  path: string;
  token: string;
}
export function createEndpoint(): Endpoint & { dispose(): void } {
  const directory =
    process.platform === "win32"
      ? null
      : mkdtempSync(join(tmpdir(), "mh-ipc-"));
  if (directory) chmodSync(directory, 0o700);
  return {
    path: directory
      ? join(directory, "s")
      : `\\\\.\\pipe\\mh-${randomBytes(16).toString("hex")}`,
    token: randomBytes(32).toString("hex"),
    dispose() {
      if (directory) rmSync(directory, { recursive: true, force: true });
    },
  };
}
export function isAppUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (
      u.protocol === "metahub-app:" &&
      u.host === "desktop" &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}
class Frames {
  private iterator: AsyncIterator<Buffer>;
  private buffered = Buffer.alloc(0);
  constructor(readonly socket: Socket) {
    this.iterator = socket[Symbol.asyncIterator]();
  }
  private async bytes(n: number): Promise<Buffer> {
    while (this.buffered.length < n) {
      const item = await this.iterator.next();
      if (item.done) throw new Error("local transport disconnected");
      this.buffered = Buffer.concat([this.buffered, item.value]);
    }
    const out = this.buffered.subarray(0, n);
    this.buffered = this.buffered.subarray(n);
    return out;
  }
  async read() {
    const header = await this.bytes(5),
      length = header.readUInt32BE(1);
    if (length > LIMIT || header[0]! > END)
      throw new Error("invalid local transport frame");
    return { type: header[0], data: await this.bytes(length) };
  }
  async write(type: number, data: Uint8Array = new Uint8Array()) {
    if (data.byteLength > LIMIT)
      throw new Error("local transport frame too large");
    const header = Buffer.alloc(5);
    header[0] = type;
    header.writeUInt32BE(data.byteLength, 1);
    await new Promise<void>((resolve, reject) =>
      this.socket.write(Buffer.concat([header, data]), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }
  json(value: unknown) {
    return this.write(META, Buffer.from(JSON.stringify(value)));
  }
  async metadata() {
    const frame = await this.read();
    if (frame.type !== META) throw new Error("expected transport metadata");
    return JSON.parse(frame.data.toString());
  }
  body(done: () => void = () => {}, maximum = Infinity) {
    let received = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            const frame = await this.read();
            if (frame.type === END) {
              controller.close();
              done();
            } else if (frame.type === DATA) {
              received += frame.data.length;
              if (received > maximum) throw new Error("request body too large");
              controller.enqueue(frame.data);
            } else throw new Error("unexpected transport metadata");
          } catch (error) {
            controller.error(error);
            this.socket.destroy();
            done();
          }
        },
        cancel: () => {
          this.socket.destroy();
          done();
        },
      },
      { highWaterMark: 1 },
    );
  }
  async send(body: ReadableStream<Uint8Array> | null) {
    if (body) {
      const reader = body.getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      this.socket.once("close", cancel);
      try {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          for (let i = 0; i < item.value.length; i += LIMIT)
            await this.write(DATA, item.value.subarray(i, i + LIMIT));
        }
      } finally {
        this.socket.off("close", cancel);
        reader.releaseLock();
      }
    }
    await this.write(END);
  }
}
export function listenLocal(
  endpoint: Endpoint,
  handle: (req: Request) => Promise<Response>,
) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    const abort = new AbortController();
    socket.on("error", () => {});
    socket.once("close", () => {
      sockets.delete(socket);
      abort.abort();
    });
    socket.once("end", () => {
      abort.abort();
      socket.destroy();
    });
    const frames = new Frames(socket);
    const timer = setTimeout(() => socket.destroy(), 5000);
    void (async () => {
      const meta = await frames.metadata();
      const token = Buffer.from(
        typeof meta.token === "string" ? meta.token : "",
      );
      const expected = Buffer.from(endpoint.token);
      if (
        meta.version !== TRANSPORT_VERSION ||
        token.length !== expected.length ||
        !timingSafeEqual(token, expected)
      )
        throw new Error("transport authentication failed");
      if (
        typeof meta.path !== "string" ||
        !meta.path.startsWith("/") ||
        meta.path.startsWith("//")
      )
        throw new Error("invalid transport path");
      clearTimeout(timer);
      const headers = new Headers(meta.headers);
      headers.set("host", "127.0.0.1:1");
      headers.set("origin", INTERNAL_ORIGIN);
      headers.set("sec-fetch-site", "same-origin");
      const body =
        meta.method === "GET" || meta.method === "HEAD"
          ? null
          : frames.body(
              () => {
                void frames
                  .read()
                  .finally(() => socket.destroy())
                  .catch(() => {});
              },
              128 * 1024 * 1024,
            );
      const request = new Request(INTERNAL_ORIGIN + meta.path, {
        method: meta.method,
        headers,
        signal: abort.signal,
        ...(meta.method === "GET" || meta.method === "HEAD"
          ? {}
          : { body, duplex: "half" }),
      } as RequestInit);
      if (meta.method === "GET" || meta.method === "HEAD") {
        const frame = await frames.read();
        if (frame.type !== END) throw new Error("unexpected request body");
        void frames
          .read()
          .finally(() => socket.destroy())
          .catch(() => {});
      }
      const response = await handle(request);
      await frames.json({
        version: TRANSPORT_VERSION,
        status: response.status,
        headers: headerPairs(response.headers),
      });
      await frames.send(response.body);
      socket.end();
    })()
      .catch((error) => {
        if (!abort.signal.aborted)
          console.warn(
            "[desktop IPC] request failed",
            error instanceof Error ? error.name : "Error",
          );
        socket.destroy();
      })
      .finally(() => clearTimeout(timer));
  });
  const ready = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint.path, () => {
      if (process.platform !== "win32") chmodSync(endpoint.path, 0o600);
      resolve();
    });
  });
  return {
    ready,
    stop() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
export async function localFetch(
  endpoint: Endpoint,
  request: Request,
): Promise<Response> {
  const socket = createConnection(endpoint.path);
  socket.on("error", () => {});
  const frames = new Frames(socket);
  const deadline = setTimeout(
    () => socket.destroy(new Error("local response headers timed out")),
    15000,
  );
  const abort = () => socket.destroy(new Error("local request cancelled"));
  request.signal.addEventListener("abort", abort, { once: true });
  const cleanup = () => {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", abort);
  };
  socket.once("close", cleanup);
  if (request.signal.aborted) {
    socket.destroy();
    throw new Error("local request cancelled");
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const url = new URL(request.url);
    await frames.json({
      version: TRANSPORT_VERSION,
      token: endpoint.token,
      method: request.method,
      path: (url.pathname || "/") + url.search,
      headers: headerPairs(request.headers),
    });
    void frames.send(request.body).catch(() => socket.destroy());
    const meta = await frames.metadata();
    clearTimeout(deadline);
    if (meta.version !== TRANSPORT_VERSION)
      throw new Error("incompatible desktop transport");
    const body = frames.body(() => {
      cleanup();
      socket.destroy();
    });
    if (request.method === "HEAD" || [204, 205, 304].includes(meta.status)) {
      await body.cancel();
      return new Response(null, { status: meta.status, headers: meta.headers });
    }
    return new Response(body, { status: meta.status, headers: meta.headers });
  } catch (error) {
    cleanup();
    socket.destroy();
    throw error;
  }
}
