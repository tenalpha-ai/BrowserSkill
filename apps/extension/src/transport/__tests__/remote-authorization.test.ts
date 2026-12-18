import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateRemoteEndpoint,
  addRemoteConnection,
  removeRemoteConnection,
  renewRemoteAuthorization,
  watchRemoteAuthorization,
} from "../remote-authorization";
import type { RemoteEndpoint } from "../remote-endpoint";

let list: RemoteEndpoint[];
vi.mock("../remote-storage", () => ({
  initializeRemoteStorage: async () => {},
  REMOTE_CONNECTION_REVISION: "revision",
  readRemoteConnections: async () => structuredClone(list),
  writeRemoteConnections: async (next: RemoteEndpoint[]) => {
    list = structuredClone(next);
  },
}));
const stored = (url = endpoint.url) => list.find((e) => e.url === url) as RemoteEndpoint;
let changes: (changes: Record<string, unknown>, area: string) => void;
const endpoint: RemoteEndpoint = {
  url: "wss://gateway.example/api/v1/local-browser/extension",
  token: "a".repeat(43),
  deviceId: "a".repeat(32),
  expiresAt: "2099-01-01T00:00:00Z",
  renewAfter: "2020-01-01T00:00:00Z",
};
const response = () =>
  new Response(
    JSON.stringify({
      device_id: endpoint.deviceId,
      expires_at: "2099-02-01T00:00:00Z",
      renew_after: "2099-01-01T00:00:00Z",
    }),
    { status: 200 },
  );
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-14T00:00:00Z"));
  list = [{ ...endpoint }];
  vi.stubGlobal("chrome", {
    runtime: { onMessage: { addListener: vi.fn() } },
    alarms: {
      get: vi.fn(async () => undefined),
      create: vi.fn(async () => {}),
      clear: vi.fn(async () => true),
      onAlarm: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    storage: {
      onChanged: {
        addListener: vi.fn((listener) => {
          changes = listener;
        }),
        removeListener: vi.fn(),
      },
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response()),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe("durable remote authorization", () => {
  it("exchanges a pairing link over HTTPS without putting credentials in the URL", async () => {
    const result = await activateRemoteEndpoint({ url: endpoint.url, token: endpoint.token });
    const [url, options] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe("https://gateway.example/api/v1/local-browser/extension/authorize");
    expect(options?.redirect).toBe("error");
    expect(options?.credentials).toBe("omit");
    expect(options?.headers).toEqual(
      expect.objectContaining({ Authorization: `Bearer ${endpoint.token}` }),
    );
    expect(result.token).not.toBe(endpoint.token);
    expect(result.deviceId).toBe(endpoint.deviceId);
    expect(JSON.parse(String(options?.body)).next_token).toBe(result.token);
  });
  it("retains the candidate after a lost response and retries the same rotation", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("connection lost"));
    await renewRemoteAuthorization();
    const pending = stored();
    expect(pending.token).toBe(endpoint.token);
    expect(pending.pendingToken).toHaveLength(43);
    expect(pending.renewalFailure).toBe("unavailable");
    await renewRemoteAuthorization();
    expect(fetch).toHaveBeenCalledOnce();
    vi.mocked(Date.now).mockReturnValue(Date.now() + 60_000);
    await renewRemoteAuthorization();
    expect(stored().token).toBe(pending.pendingToken);
    expect(stored().pendingToken).toBeUndefined();
    expect(stored().renewalFailure).toBeUndefined();
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).next_token).toBe(
      JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)).next_token,
    );
  });
  it.each([
    { device_id: "wrong", expires_at: "2099-02-01T00:00:00Z", renew_after: "2099-01-01T00:00:00Z" },
    {
      device_id: "b".repeat(32),
      expires_at: "2099-02-01T00:00:00Z",
      renew_after: "2099-01-01T00:00:00Z",
    },
    { device_id: endpoint.deviceId, expires_at: "invalid", renew_after: "2099-01-01T00:00:00Z" },
  ])("does not persist an invalid renewal response", async (data) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(data)));
    await renewRemoteAuthorization();
    expect(stored().token).toBe(endpoint.token);
  });
  it("does not renew a current authorization", async () => {
    list = [{ ...endpoint, renewAfter: "2099-01-01T00:00:00Z" }];
    await renewRemoteAuthorization();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reports an authorization rejection without discarding a retry candidate", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await renewRemoteAuthorization();
    expect(stored().renewalFailure).toBe("rejected");
    expect(stored().token).toBe(endpoint.token);
    expect(stored().pendingToken).toHaveLength(43);
  });
  it("does not start a fresh rotation for an expired authorization", async () => {
    list = [{ ...endpoint, expiresAt: "2020-01-01T00:00:00Z" }];
    await renewRemoteAuthorization();
    expect(fetch).not.toHaveBeenCalled();
    expect(stored().pendingToken).toBeUndefined();
  });
  it("can confirm a lost rotation response after the previous local expiry", async () => {
    list = [{ ...endpoint, expiresAt: "2020-01-01T00:00:00Z", pendingToken: "b".repeat(43) }];
    await renewRemoteAuthorization();
    expect(stored().token).toBe("b".repeat(43));
    expect(stored().pendingToken).toBeUndefined();
  });
  it("serializes disconnect with rotation so an old response cannot restore credentials", async () => {
    let resolve!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    const renewing = renewRemoteAuthorization();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    const disconnecting = removeRemoteConnection(endpoint.url);
    resolve(response());
    await renewing;
    await disconnecting;
    expect(list).toEqual([]);
  });
});

it("only schedules renewal alarms while a remote server is paired", async () => {
  list = [];
  const watcher = watchRemoteAuthorization();
  await vi.waitFor(() => expect(chrome.alarms.clear).toHaveBeenCalled());
  expect(chrome.alarms.create).not.toHaveBeenCalled();
  list = [{ ...endpoint, renewAfter: "2099-01-01T00:00:00Z" }];
  changes({ revision: {} }, "local");
  await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledOnce());
  expect(fetch).not.toHaveBeenCalled();
  list = [];
  changes({ revision: {} }, "local");
  await vi.waitFor(() => expect(chrome.alarms.clear).toHaveBeenCalledTimes(2));
  watcher.dispose();
});

it("a renewal failure cannot resurrect a server removed meanwhile", async () => {
  let reject!: (reason: Error) => void;
  vi.mocked(fetch).mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  const renewing = renewRemoteAuthorization();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  list = [];
  reject(new Error("offline"));
  await renewing;
  expect(list).toEqual([]);
});

describe("several remote servers", () => {
  const other: RemoteEndpoint = {
    ...endpoint,
    url: "wss://other.example/extension",
    deviceId: "c".repeat(32),
  };

  it("pairing a second server keeps the first", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          device_id: other.deviceId,
          expires_at: "2099-02-01T00:00:00Z",
          renew_after: "2099-01-01T00:00:00Z",
        }),
      ),
    );
    expect(await addRemoteConnection(`${other.url}#${"d".repeat(43)}`)).toBe(other.url);
    expect(list.map((e) => e.url)).toEqual([endpoint.url, other.url]);
    expect(stored().token).toBe(endpoint.token);
  });

  it("re-pairing a server replaces only its own grant", async () => {
    list = [{ ...endpoint }, { ...other }];
    await addRemoteConnection(`${endpoint.url}#${"d".repeat(43)}`);
    expect(list).toHaveLength(2);
    expect(stored().token).not.toBe(endpoint.token);
    expect(stored(other.url)).toEqual(other);
  });

  it("removing one server leaves the other connected", async () => {
    list = [{ ...endpoint }, { ...other }];
    await removeRemoteConnection(endpoint.url);
    expect(list).toEqual([other]);
    await removeRemoteConnection(null);
    expect(list).toEqual([]);
  });

  it("one server failing to renew does not hold back the other", async () => {
    list = [{ ...endpoint }, { ...other }];
    vi.mocked(fetch)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            device_id: other.deviceId,
            expires_at: "2099-02-01T00:00:00Z",
            renew_after: "2099-01-01T00:00:00Z",
          }),
        ),
      );
    await renewRemoteAuthorization();
    expect(stored().renewalFailure).toBe("unavailable");
    expect(stored().token).toBe(endpoint.token);
    expect(stored(other.url).token).not.toBe(other.token);
    expect(stored(other.url).pendingToken).toBeUndefined();
  });
});

it("invokes onAuthorized when a server is paired or removed via runtime message", async () => {
  const popupUrl = "chrome-extension://test-ext/popup.html";
  Object.assign(chrome.runtime, {
    id: "test-ext",
    getURL: (path: string) => `chrome-extension://test-ext/${path}`,
  });
  let onRuntimeMessage!: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (response?: unknown) => void,
  ) => unknown;
  vi.mocked(chrome.runtime.onMessage.addListener).mockImplementation((listener) => {
    onRuntimeMessage = listener as typeof onRuntimeMessage;
  });
  const onAuthorized = vi.fn();
  const watcher = watchRemoteAuthorization({ onAuthorized });
  try {
    const reply = vi.fn();
    onRuntimeMessage(
      {
        kind: "bsk-remote-authorization",
        pairing: `${endpoint.url}#${endpoint.token}`,
      },
      { id: "test-ext", url: popupUrl } as chrome.runtime.MessageSender,
      reply,
    );
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ url: endpoint.url }));
    expect(onAuthorized).toHaveBeenCalledTimes(1);

    const removeReply = vi.fn();
    onRuntimeMessage(
      { kind: "bsk-remote-authorization", remove: endpoint.url },
      { id: "test-ext", url: popupUrl } as chrome.runtime.MessageSender,
      removeReply,
    );
    await vi.waitFor(() => expect(removeReply).toHaveBeenCalledWith({ ok: true }));
    expect(onAuthorized).toHaveBeenCalledTimes(2);
    expect(list).toEqual([]);
  } finally {
    watcher.dispose();
  }
});
