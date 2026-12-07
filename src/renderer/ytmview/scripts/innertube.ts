// YouTube Music (InnerTube) requests made from inside the YTM page.
//
// Running here means every request uses the page's own live, signed-in session: there are no copied cookies that can
// go stale, and Google keeps the session refreshed exactly as it does for normal use of YTM.

export type Result<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string };

declare const ytcfg: { get(key: string): any };

async function sha1Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function cookie(name: string): string | null {
  const match = document.cookie.match(
    new RegExp(
      `(?:^|; )${name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&")}=([^;]*)`,
    ),
  );
  return match ? decodeURIComponent(match[1]) : null;
}

async function authorizationHeader(): Promise<string | null> {
  const sapisid = cookie("SAPISID") ?? cookie("__Secure-3PAPISID");
  if (!sapisid) return null;
  const timestamp = Math.floor(Date.now() / 1000);
  return `SAPISIDHASH ${timestamp}_${await sha1Hex(`${timestamp} ${sapisid} ${location.origin}`)}`;
}

/**
 * POST to /youtubei/v1/<endpoint> as the signed-in YTM page.
 * `client` overrides fields of the request context's client (for example to ask as the YouTube web client).
 */
export async function innertube<T = any>(
  endpoint: string,
  body: Record<string, unknown>,
  client?: Record<string, unknown>,
): Promise<Result<T>> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Origin": location.origin,
      "X-Goog-AuthUser": String(ytcfg.get("SESSION_INDEX") ?? 0),
      "X-Youtube-Client-Name": String(
        ytcfg.get("INNERTUBE_CONTEXT_CLIENT_NAME") ?? 67,
      ),
      "X-Youtube-Client-Version": String(
        ytcfg.get("INNERTUBE_CLIENT_VERSION") ?? "",
      ),
    };
    const authorization = await authorizationHeader();
    if (authorization) headers["Authorization"] = authorization;
    const visitorData = ytcfg.get("VISITOR_DATA");
    if (visitorData) headers["X-Goog-Visitor-Id"] = visitorData;
    const pageId = ytcfg.get("DELEGATED_SESSION_ID");
    if (pageId) headers["X-Goog-PageId"] = pageId;

    let context = ytcfg.get("INNERTUBE_CONTEXT");
    if (client)
      context = { ...context, client: { ...context?.client, ...client } };

    const response = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({ context, ...body }),
    });
    if (!response.ok) {
      let message = response.statusText;
      try {
        message = (await response.json())?.error?.message ?? message;
      } catch {
        /* not JSON */
      }
      return { ok: false, status: response.status, message };
    }
    return { ok: true, value: (await response.json()) as T };
  } catch (error) {
    // Network failure (offline, page navigating, etc.)
    return { ok: false, status: 0, message: String(error) };
  }
}
