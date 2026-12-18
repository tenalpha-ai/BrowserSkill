import { afterEach, beforeEach, expect, it, vi } from "vitest";

let values: Record<string, unknown>;
let storage: typeof import("../remote-storage");
let database: Map<string, unknown>;
const endpoint = { url: "wss://browser.example/extension", token: "a".repeat(43) };
const other = { url: "wss://other.example/extension", token: "b".repeat(43) };

beforeEach(async () => {
  vi.resetModules();
  values = {};
  database = new Map();
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: vi.fn(async () => ({ ...values })),
        set: vi.fn(async (next) => Object.assign(values, next)),
        remove: vi.fn(async (key: string) => {
          delete values[key];
        }),
        setAccessLevel: vi.fn(async () => {
          expect(values.bsk_remote_endpoint).toBeUndefined();
        }),
      },
    },
  });
  vi.stubGlobal("indexedDB", {
    open: vi.fn(() => {
      throw new Error("storage unavailable");
    }),
  });
  storage = await import("../remote-storage");
});
afterEach(() => vi.unstubAllGlobals());

function availableDatabase() {
  vi.mocked(indexedDB.open).mockImplementation(() => {
    const request = {
      result: {
        close: vi.fn(),
        transaction: () => {
          const transaction = {
            oncomplete: () => {},
            objectStore: () => ({
              get: (key: string) => ({ result: structuredClone(database.get(key)) }),
              put: (value: unknown, key: string) => {
                database.set(key, structuredClone(value));
                return {};
              },
              delete: (key: string) => {
                database.delete(key);
                return {};
              },
            }),
          };
          queueMicrotask(() => transaction.oncomplete());
          return transaction;
        },
      },
      onsuccess: () => {},
    };
    queueMicrotask(() => request.onsuccess());
    return request as unknown as IDBOpenDBRequest;
  });
}

it("fresh local users do not depend on IndexedDB", async () => {
  expect(await storage.readRemoteConnections()).toEqual([]);
  expect(indexedDB.open).not.toHaveBeenCalled();
});

it("unreadable storage for a paired profile fails closed", async () => {
  values[storage.REMOTE_CONNECTION_REVISION] = "old-revision";
  await expect(storage.readRemoteConnections()).rejects.toThrow("storage unavailable");
});

it("keeps several servers and never exposes their credentials to content scripts", async () => {
  availableDatabase();
  await storage.writeRemoteConnections([endpoint, other]);
  expect(await storage.readRemoteConnections()).toEqual([endpoint, other]);
  expect(JSON.stringify(values)).not.toContain(endpoint.token);
  expect(JSON.stringify(values)).not.toContain(other.token);
});

it("rejects two grants for the same server", async () => {
  availableDatabase();
  await expect(storage.writeRemoteConnections([endpoint, endpoint])).rejects.toThrow("Duplicate");
});

it("a failed write leaves the revision untouched", async () => {
  await expect(storage.writeRemoteConnections([endpoint])).rejects.toThrow("storage unavailable");
  expect(values[storage.REMOTE_CONNECTION_REVISION]).toBeUndefined();
});

it("0.7 remote mode becomes a one-server list without re-pairing", async () => {
  availableDatabase();
  database.set("endpoint", endpoint);
  values[storage.REMOTE_CONNECTION_MODE] = "remote";
  values[storage.REMOTE_CONNECTION_REVISION] = "old-revision";
  expect(await storage.readRemoteConnections()).toEqual([endpoint]);
  await storage.writeRemoteConnections([endpoint, other]);
  expect(database.has("endpoint")).toBe(false);
  expect(values[storage.REMOTE_CONNECTION_MODE]).toBeUndefined();
  expect(await storage.readRemoteConnections()).toEqual([endpoint, other]);
});

it("0.7 local mode keeps its set-aside grant inactive", async () => {
  availableDatabase();
  database.set("endpoint", endpoint);
  values[storage.REMOTE_CONNECTION_MODE] = "local";
  values[storage.REMOTE_CONNECTION_REVISION] = "old-revision";
  expect(await storage.readRemoteConnections()).toEqual([]);
});

it("a missing credential in 0.7 remote mode is an error", async () => {
  availableDatabase();
  values[storage.REMOTE_CONNECTION_MODE] = "remote";
  await expect(storage.readRemoteConnections()).rejects.toThrow("authorization is missing");
});

it("a failed legacy migration never exposes its credential to content scripts", async () => {
  values.bsk_remote_endpoint = endpoint;
  await expect(storage.readRemoteConnections()).rejects.toThrow("storage unavailable");
  expect(chrome.storage.local.setAccessLevel).not.toHaveBeenCalled();
  expect(values.bsk_remote_endpoint).toEqual(endpoint);
});

it("migrates a gateway-era grant before restoring ordinary settings access", async () => {
  availableDatabase();
  values.bsk_remote_endpoint = endpoint;
  expect(await storage.readRemoteConnections()).toEqual([endpoint]);
  expect(values.bsk_remote_endpoint).toBeUndefined();
  expect(chrome.storage.local.setAccessLevel).toHaveBeenCalledOnce();
});
