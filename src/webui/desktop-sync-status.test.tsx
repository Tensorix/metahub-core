/** @jsxImportSource preact */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { DataMap } from "./api.ts";
import { DesktopSyncIndicator } from "./desktop-sync-status.tsx";
import { closeMenu, UiHost } from "./ui.tsx";

GlobalRegistrator.register();

const originalFetch = globalThis.fetch;
let host: HTMLDivElement;

const MOCK_DATA_MAP = {
  state: {
    state: "peer_error",
    places: 2,
    pendingBlobCount: 0,
    pendingBlobBytes: 0,
    pendingChanges: 0,
    oldestSyncedAt: Date.now() - 12 * 3600 * 1000,
  },
  places: [
    {
      kind: "self",
      url: null,
      label: "This device",
      freshness: "live",
      syncedAt: Date.now(),
      error: null,
      acknowledgedSeq: 10,
      highWaterSeq: 10,
      lag: 0,
      roles: ["replica"],
    },
    {
      kind: "device",
      url: "http://106.15.75.26:7777",
      label: "106.15.75.26:7777",
      freshness: "error",
      syncedAt: null,
      error: "connect ECONNREFUSED",
      acknowledgedSeq: 0,
      highWaterSeq: 10,
      lag: 10,
      roles: ["replica"],
    },
    {
      kind: "bucket",
      url: "s3://metahub-1252110546",
      label: "metahub-1252110546",
      freshness: "never",
      syncedAt: Date.now() - 12 * 3600 * 1000,
      error: null,
      acknowledgedSeq: 8,
      highWaterSeq: 10,
      lag: 2,
      roles: ["backend"],
    },
    {
      kind: "bucket",
      url: "s3://current-bucket",
      label: "current-bucket",
      freshness: "current",
      syncedAt: Date.now() - 60_000,
      error: null,
      acknowledgedSeq: 10,
      highWaterSeq: 10,
      lag: 0,
      roles: ["backend"],
    },
  ],
} as unknown as DataMap;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  location.hash = "";
});

afterEach(async () => {
  await act(async () => {
    closeMenu();
    render(null, host);
  });
  globalThis.fetch = originalFetch;
  location.hash = "";
  host.remove();
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

test("opens compact sync popover with error details, hides action for current peers, retries, and navigates to manage connections", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/api/sync/health")) return Response.json(MOCK_DATA_MAP);
    if (url.includes("/api/peer/sync?")) return Response.json({ ok: false });
    if (url.includes("/api/local-recovery/check?")) {
      return Response.json({
        workspaceAccess: [{
          url: "http://106.15.75.26:7777",
          kind: "error",
          errorKind: "unreachable",
          checkedAt: Date.UTC(2026, 11, 10, 5, 0, 0),
        }],
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;

  act(() => {
    render(<><UiHost /><DesktopSyncIndicator variant="footer" /></>, host);
  });
  await act(async () => {
    await Bun.sleep(10);
  });

  const trigger = host.querySelector<HTMLButtonElement>("button.sync-ind")!;
  expect(trigger.textContent).toContain("部分连接不可用");

  act(() => {
    trigger.click();
  });
  await act(async () => {
    await Bun.sleep(10);
  });

  const pop = host.querySelector<HTMLElement>(".pop");
  const panel = host.querySelector<HTMLElement>(".desktop-sync-panel");
  expect(pop).not.toBeNull();
  expect(panel).not.toBeNull();
  expect(panel!.querySelector(".desktop-sync-head strong")?.textContent).toBe("同步状态");
  expect(panel!.querySelector(".desktop-sync-badge")?.textContent).toContain("部分连接不可用");
  expect(panel!.querySelector(".desktop-sync-head p")?.textContent).toBe("可继续使用本地内容");

  const rows = Array.from(panel!.querySelectorAll<HTMLElement>(".desktop-sync-row"));
  expect(rows).toHaveLength(3);

  // Errored device row
  expect(rows[0]!.classList.contains("is-warning")).toBe(true);
  expect(rows[0]!.querySelector(".desktop-sync-row-head strong")?.textContent).toBe("106.15.75.26:7777");
  const retryBtn = rows[0]!.querySelector<HTMLButtonElement>(".desktop-sync-action")!;
  expect(retryBtn.textContent?.trim()).toBe("重试同步");
  expect(retryBtn.classList.contains("is-primary")).toBe(true);
  const detailBtn = rows[0]!.querySelector<HTMLButtonElement>(".desktop-sync-detail-btn")!;
  expect(detailBtn.textContent).toContain("技术详情");
  expect(detailBtn.getAttribute("aria-expanded")).toBe("false");
  expect(rows[0]!.querySelector(".desktop-sync-diag")).toBeNull();

  // Unconfirmed bucket row uses secondary action
  expect(rows[1]!.querySelector(".desktop-sync-row-head strong")?.textContent).toBe("metahub-1252110546");
  const syncBtn = rows[1]!.querySelector<HTMLButtonElement>(".desktop-sync-action")!;
  expect(syncBtn.textContent?.trim()).toBe("立即同步");
  expect(syncBtn.classList.contains("is-primary")).toBe(false);

  // Current bucket row hides action button and shows check mark
  expect(rows[2]!.classList.contains("is-current")).toBe(true);
  expect(rows[2]!.querySelector(".desktop-sync-action")).toBeNull();
  expect(rows[2]!.querySelector(".desktop-sync-ok-mark")).not.toBeNull();

  // Retry failed peer calls /api/peer/sync and /api/local-recovery/check
  await act(async () => {
    retryBtn.click();
    await Bun.sleep(15);
  });

  expect(requests.some(u => u.includes("/api/peer/sync?url=http%3A%2F%2F106.15.75.26%3A7777"))).toBe(true);
  expect(requests.some(u => u.includes("/api/local-recovery/check?url=http%3A%2F%2F106.15.75.26%3A7777"))).toBe(true);

  // Expand technical details accordion
  act(() => {
    detailBtn.click();
  });
  expect(detailBtn.getAttribute("aria-expanded")).toBe("true");
  expect(rows[0]!.querySelector(".desktop-sync-diag p")?.textContent).toContain("106.15.75.26:7777");
  expect(rows[0]!.querySelector(".desktop-sync-diag p")?.textContent).toContain("unreachable");

  // Manage connections closes popover and navigates to backup settings
  act(() => {
    panel!.querySelector<HTMLButtonElement>(".desktop-sync-manage")!.click();
  });
  expect(host.querySelector(".desktop-sync-panel")).toBeNull();
  expect(location.hash).toBe("#/settings?sec=backup");
});
