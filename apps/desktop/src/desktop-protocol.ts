import { APP_ORIGIN, INTERNAL_ORIGIN, isAppUrl } from "./local-transport";
const FILE_ASSETS: Record<string, string> = {
  "/_desktop/file-editor.html": "file-editor.html",
  "/_desktop/file-editor.js": "file-editor.js",
  "/_desktop/file-editor.css": "file-editor.css",
};
export function desktopProtocol(
  fetchLocal: (request: Request) => Promise<Response>,
  fetchAsset: (name: string) => Promise<Response>,
) {
  return async (request: Request): Promise<Response> => {
    if (!isAppUrl(request.url))
      return new Response("Forbidden", { status: 403 });
    const origin = request.headers.get("origin"),
      site = request.headers.get("sec-fetch-site");
    if ((origin && origin !== APP_ORIGIN) || site === "cross-site")
      return new Response("Forbidden", { status: 403 });
    const asset = FILE_ASSETS[new URL(request.url).pathname];
    if (asset && request.method === "GET") return fetchAsset(asset);
    const requestId = crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set("x-request-id", requestId);
    try {
      const response = await fetchLocal(new Request(request, { headers }));
      response.headers.set("x-request-id", requestId);
      const location = response.headers.get("location");
      if (location?.startsWith(INTERNAL_ORIGIN + "/"))
        response.headers.set(
          "location",
          APP_ORIGIN + location.slice(INTERNAL_ORIGIN.length),
        );
      return response;
    } catch (error) {
      if (request.signal.aborted) throw error;
      console.warn(
        "[desktop request failed]",
        JSON.stringify({
          requestId,
          method: request.method,
          path: new URL(request.url).pathname,
          code: (error as { code?: string })?.code ?? "local_transport",
        }),
      );
      return Response.json(
        {
          code: "local_service_unavailable",
          requestId,
          error: "本地服务连接失败，请重试；未保存内容仍保留。",
        },
        { status: 503, headers: { "x-request-id": requestId } },
      );
    }
  };
}
