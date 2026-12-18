import { openCredentialDatabase } from "./credential-db";
import { REMOTE_ENDPOINT_KEY, type RemoteEndpoint, readRemoteEndpoint } from "./remote-endpoint";

/** Only this non-secret revision is exposed through chrome.storage.local. */
export const REMOTE_CONNECTION_REVISION = "bsk_remote_connection_revision";
/** Up to 0.7, "remote" selected the single stored grant and "local" set it aside. */
export const REMOTE_CONNECTION_MODE = "bsk_connection_mode";
const STORE = "connection";
/** One grant per remote server, keyed by its WebSocket URL. */
const LIST = "endpoints";
const LEGACY_SINGLE = "endpoint";
const MIGRATING = "bsk_remote_storage_migrating";

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | undefined,
): Promise<T | undefined> {
  const database = await openCredentialDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("Authorization storage failed"));
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

function readList(value: unknown): RemoteEndpoint[] {
  if (!Array.isArray(value)) throw new Error("Invalid stored remote connections");
  const endpoints = value.map((item) => {
    const endpoint = readRemoteEndpoint(item);
    if (!endpoint) throw new Error("Invalid stored remote connections");
    return endpoint;
  });
  if (new Set(endpoints.map((e) => e.url)).size !== endpoints.length)
    throw new Error("Duplicate remote connection");
  return endpoints;
}

/** Every remote server this browser is paired with. Fails closed on unreadable storage. */
export async function readRemoteConnections(): Promise<RemoteEndpoint[]> {
  await initializeRemoteStorage();
  const values = await chrome.storage.local.get([
    REMOTE_CONNECTION_MODE,
    REMOTE_CONNECTION_REVISION,
  ]);
  // Fresh profiles never open the credential database.
  if (
    values[REMOTE_CONNECTION_MODE] === undefined &&
    values[REMOTE_CONNECTION_REVISION] === undefined
  )
    return [];
  const list = await withStore("readonly", (store) => store.get(LIST));
  if (list !== undefined) return readList(list);
  // A profile from 0.7 or earlier holds at most one grant, live only while "remote" was selected.
  const mode = values[REMOTE_CONNECTION_MODE];
  if (mode !== undefined && mode !== "remote" && mode !== "local")
    throw new Error("Invalid connection mode");
  if (mode === "local") return [];
  const endpoint = readRemoteEndpoint(
    await withStore("readonly", (store) => store.get(LEGACY_SINGLE)),
  );
  if (mode === "remote" && !endpoint) throw new Error("Remote authorization is missing");
  return endpoint ? [endpoint] : [];
}

/** Replace the whole set. The credential is durable before listeners hear of the change. */
export async function writeRemoteConnections(endpoints: RemoteEndpoint[]): Promise<void> {
  const validated = readList(endpoints);
  await withStore("readwrite", (store) => {
    store.put(validated, LIST);
    store.delete(LEGACY_SINGLE);
    return undefined;
  });
  await chrome.storage.local.remove(REMOTE_CONNECTION_MODE);
  await chrome.storage.local.set({ [REMOTE_CONNECTION_REVISION]: crypto.randomUUID() });
}

let initialization: Promise<void> | undefined;
/** Migrate the previous gateway client's credential before restoring ordinary
 * preference access. Extension-origin IndexedDB is not available to page content scripts. */
export function initializeRemoteStorage(): Promise<void> {
  initialization ??= (async () => {
    const values = await chrome.storage.local.get([REMOTE_ENDPOINT_KEY, MIGRATING]);
    if (values[REMOTE_ENDPOINT_KEY] === undefined && !values[MIGRATING]) return;
    await chrome.storage.local.set({ [MIGRATING]: true });
    if (
      values[REMOTE_ENDPOINT_KEY] !== undefined &&
      (await withStore("readonly", (store) => store.get(LEGACY_SINGLE))) === undefined
    ) {
      const endpoint = readRemoteEndpoint(values[REMOTE_ENDPOINT_KEY]);
      await withStore("readwrite", (store) => store.put(endpoint, LEGACY_SINGLE));
    }
    await chrome.storage.local.remove(REMOTE_ENDPOINT_KEY);
    await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" });
    await chrome.storage.local.set({ [REMOTE_CONNECTION_REVISION]: crypto.randomUUID() });
    await chrome.storage.local.remove(MIGRATING);
  })().catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}
