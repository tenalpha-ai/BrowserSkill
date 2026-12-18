import { parseRemoteEndpoint, type RemoteEndpoint, readRemoteEndpoint } from "./remote-endpoint";
import {
  initializeRemoteStorage,
  REMOTE_CONNECTION_REVISION,
  readRemoteConnections,
  writeRemoteConnections,
} from "./remote-storage";

class AuthorizationRejected extends Error {}
const RENEWAL_RETRY_MS = 60_000;
const AUTHORIZATION_ALARM = "bsk-remote-authorization";

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function authorize(
  endpoint: RemoteEndpoint,
  action: "pair" | "renew",
  nextToken: string,
): Promise<RemoteEndpoint> {
  const url = new URL(endpoint.url);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = url.pathname.replace(/\/$/, "") + "/authorize";
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ action, next_token: nextToken, label: "Chrome · BrowserSkill" }),
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 401 || response.status === 403)
    throw new AuthorizationRejected("The server rejected browser authorization");
  if (!response.ok) throw new Error("Browser authorization is temporarily unavailable");
  const data = (await response.json()) as {
    device_id: string;
    expires_at: string;
    renew_after: string;
  };
  if (
    typeof data.device_id !== "string" ||
    !data.device_id ||
    !Number.isFinite(Date.parse(data.expires_at)) ||
    !Number.isFinite(Date.parse(data.renew_after))
  ) {
    throw new Error("Invalid browser authorization response");
  }
  const updated = readRemoteEndpoint({
    url: endpoint.url,
    token: nextToken,
    deviceId: data.device_id,
    expiresAt: data.expires_at,
    renewAfter: data.renew_after,
  });
  if (!updated || (action === "renew" && updated.deviceId !== endpoint.deviceId)) {
    throw new Error("Authorization device changed");
  }
  return updated;
}

export async function activateRemoteEndpoint(endpoint: RemoteEndpoint): Promise<RemoteEndpoint> {
  return authorize(endpoint, "pair", newToken());
}

let writes: Promise<unknown> = Promise.resolve();
function serialized<T>(action: () => Promise<T>): Promise<T> {
  const result = writes.then(action, action);
  writes = result.catch(() => undefined);
  return result;
}

/** Pair with a server. A new link for a server already paired replaces that server's grant only. */
export function addRemoteConnection(pairing: string): Promise<string> {
  return serialized(async () => {
    await initializeRemoteStorage();
    const endpoint = await activateRemoteEndpoint(parseRemoteEndpoint(pairing));
    const others = (await readRemoteConnections()).filter((e) => e.url !== endpoint.url);
    await writeRemoteConnections([...others, endpoint]);
    return endpoint.url;
  });
}

/** Forget one server's grant, or every grant (`null`) to recover from unreadable storage. */
export function removeRemoteConnection(url: string | null): Promise<void> {
  return serialized(async () => {
    const remaining =
      url === null ? [] : (await readRemoteConnections()).filter((e) => e.url !== url);
    await writeRemoteConnections(remaining);
  });
}

async function replaceRemote(url: string, next: (current: RemoteEndpoint) => RemoteEndpoint) {
  const all = await readRemoteConnections();
  await writeRemoteConnections(all.map((e) => (e.url === url ? next(e) : e)));
}

let renewing = false;
/** Persist the candidate before rotating. A lost HTTP response can be retried
 * using the same old/new pair after service-worker or server restart. */
export async function renewRemoteAuthorization(): Promise<void> {
  if (renewing) return;
  renewing = true;
  try {
    const endpoints = await serialized(readRemoteConnections);
    // One server failing to renew must not hold back the others.
    await Promise.allSettled(endpoints.map((e) => serialized(() => renewRemote(e.url))));
  } finally {
    renewing = false;
  }
}
async function renewRemote(url: string): Promise<void> {
  const endpoint = (await readRemoteConnections()).find((e) => e.url === url);
  if (
    !endpoint?.deviceId ||
    !endpoint.renewAfter ||
    (!endpoint.pendingToken && Date.now() < Date.parse(endpoint.renewAfter))
  )
    return;
  // A pending rotation may already have succeeded remotely. Retry that exact
  // candidate even after the old local expiry, but never start a new expired grant.
  if (!endpoint.pendingToken && endpoint.expiresAt && Date.now() >= Date.parse(endpoint.expiresAt))
    return;
  if (
    endpoint.renewalAttemptAt &&
    Date.now() < Date.parse(endpoint.renewalAttemptAt) + RENEWAL_RETRY_MS
  )
    return;
  const nextToken = endpoint.pendingToken ?? newToken();
  const pending = {
    ...endpoint,
    pendingToken: nextToken,
    renewalAttemptAt: new Date(Date.now()).toISOString(),
  };
  await replaceRemote(url, () => pending);
  const stillPaired = async () => {
    const latest = (await readRemoteConnections()).find((e) => e.url === url);
    return (
      latest?.token === endpoint.token &&
      latest.deviceId === endpoint.deviceId &&
      latest.pendingToken === nextToken
    );
  };
  let updated: RemoteEndpoint;
  try {
    updated = await authorize(endpoint, "renew", nextToken);
  } catch (error) {
    if (await stillPaired())
      await replaceRemote(url, () => ({
        ...pending,
        renewalFailure: error instanceof AuthorizationRejected ? "rejected" : "unavailable",
      }));
    throw error;
  }
  // A re-pair or disconnect during the request must not resurrect the old grant.
  if (await stillPaired()) await replaceRemote(url, () => updated);
}

export function watchRemoteAuthorization(options: { onAuthorized?: () => void } = {}) {
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.kind !== "bsk-remote-authorization") return false;
    const valid =
      typeof message.pairing === "string" ||
      typeof message.remove === "string" ||
      message.remove === null;
    if (
      sender.url !== chrome.runtime.getURL("popup.html") ||
      sender.id !== chrome.runtime.id ||
      sender.tab !== undefined ||
      !valid
    ) {
      reply({ error: "Invalid authorization request" });
      return false;
    }
    void (
      typeof message.pairing === "string"
        ? addRemoteConnection(message.pairing).then((url) => ({ url }))
        : removeRemoteConnection(message.remove).then(() => ({ ok: true }))
    ).then(
      (result) => {
        options.onAuthorized?.();
        reply(result);
      },
      () => reply({ error: "Unable to pair; copy a new pairing link and try again" }),
    );
    return true;
  });
  let disposed = false;
  let running: Promise<void> | undefined;
  let dirty = false;
  const run = () => {
    dirty = true;
    if (running || disposed) return;
    running = (async () => {
      while (dirty && !disposed) {
        dirty = false;
        try {
          const endpoints = await readRemoteConnections();
          if (disposed) return;
          if (endpoints.length === 0) {
            await chrome.alarms.clear(AUTHORIZATION_ALARM);
          } else {
            if (!(await chrome.alarms.get(AUTHORIZATION_ALARM)))
              await chrome.alarms.create(AUTHORIZATION_ALARM, { periodInMinutes: 1 });
            await renewRemoteAuthorization();
          }
        } catch {
          // Renewal failures are persisted without secrets for the popup.
          // Storage failures stay fail-closed and are reported by its reader.
        }
      }
    })().finally(() => {
      running = undefined;
      if (dirty && !disposed) run();
    });
  };
  const listener = (alarm: chrome.alarms.Alarm) => {
    if (alarm.name === AUTHORIZATION_ALARM) run();
  };
  const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "local" && changes[REMOTE_CONNECTION_REVISION]) run();
  };
  chrome.alarms.onAlarm.addListener(listener);
  chrome.storage.onChanged.addListener(changed);
  run();
  return {
    dispose: () => {
      disposed = true;
      chrome.alarms.onAlarm.removeListener(listener);
      chrome.storage.onChanged.removeListener(changed);
    },
  };
}
