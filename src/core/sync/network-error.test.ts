import { expect, test } from "bun:test";
import { errorResponse } from "./routes";
test("native Bun connection errors become classified responses without leaking targets", async () => {
  const error = Object.assign(
    new Error(
      "Was there a typo in the url or port? https://secret:password@example.com",
    ),
    { code: "FailedToOpenSocket" },
  );
  const response = errorResponse(
    error,
    new Request("http://local/api/document"),
  );
  expect(response.status).toBe(502);
  const body = await response.json();
  expect(body.code).toBe("network");
  expect(body.requestId).toBe(response.headers.get("x-request-id"));
  expect(JSON.stringify(body)).not.toContain("password");
  expect(JSON.stringify(body)).not.toContain("typo");
});
