import {
  buildServerProfile,
  normalizeServerId,
  parseServerPointer,
  parseServerSecret,
  secretStoreKey,
  serializeServerSecret,
  type ServerFormInput,
  type ServerPointer,
  type ServerProfile,
  type ServerSecret,
} from "./profile";

export const SERVER_POINTER_STORAGE_KEY = "carozerra.mobile.server.pointer.v1";

export interface AsyncStoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface SecureStorePort {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export interface NativeSecureStore {
  readonly AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: number;
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(
    key: string,
    value: string,
    options?: { keychainAccessible?: number }
  ): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

/** Secrets stay readable after first unlock, so locked/background launches work. */
export function createSecureStorePort(native: NativeSecureStore): SecureStorePort {
  return {
    getItemAsync: (key) => native.getItemAsync(key),
    setItemAsync: (key, value) =>
      native.setItemAsync(key, value, {
        keychainAccessible: native.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      }),
    deleteItemAsync: (key) => native.deleteItemAsync(key),
  };
}

/** The keychain could not be read right now. Nothing was deleted; retry later. */
export class SecureStoreUnavailableError extends Error {
  constructor(readonly pointer: ServerPointer) {
    super("The saved login is locked or unavailable. Unlock the device and try again.");
    this.name = "SecureStoreUnavailableError";
  }
}

export interface ServerPersistenceDeps {
  storage: AsyncStoragePort;
  secure: SecureStorePort;
}

export interface SaveServerOptions {
  /** Called before any write; must resolve after the server answered ping. */
  validate?: (profile: ServerProfile) => Promise<void>;
}

type PointerListener = (pointer: ServerPointer | null) => void;

let logoutRevision = 0;

/** Monotonic counter incremented by every disconnect/logout. */
export function getLogoutRevision(): number {
  return logoutRevision;
}

export function bumpLogoutRevision(): number {
  logoutRevision += 1;
  return logoutRevision;
}

function isSecretCompatible(pointer: ServerPointer, secret: ServerSecret): boolean {
  return pointer.authKind === secret.kind;
}

/**
 * Load the saved pointer + secret. A missing or mismatched secret means the
 * user must reconnect: stale pointer material is cleared and `null` returned.
 * A failed keychain read throws and leaves both stores untouched.
 */
export async function loadServerProfile(
  deps: ServerPersistenceDeps
): Promise<ServerProfile | null> {
  const rawPointer = await deps.storage.getItem(SERVER_POINTER_STORAGE_KEY);
  if (!rawPointer) return null;

  const pointer = parseServerPointer(rawPointer);
  if (!pointer) {
    await safeRemovePointer(deps.storage);
    return null;
  }

  const key = secretStoreKey(pointer.id);
  let rawSecret: string | null;
  try {
    rawSecret = await deps.secure.getItemAsync(key);
  } catch {
    throw new SecureStoreUnavailableError(pointer);
  }
  const secret = parseServerSecret(rawSecret);
  if (!secret || !isSecretCompatible(pointer, secret)) {
    // Missing/lost Keychain entry after device restore: require reconnect.
    await safeDeleteSecret(deps.secure, key);
    await safeRemovePointer(deps.storage);
    return null;
  }
  return { pointer, secret };
}

async function safeRemovePointer(storage: AsyncStoragePort): Promise<void> {
  try {
    await storage.removeItem(SERVER_POINTER_STORAGE_KEY);
  } catch {
    // Best-effort cleanup of an already invalid pointer.
  }
}

async function safeDeleteSecret(
  secure: SecureStorePort,
  key: string
): Promise<void> {
  try {
    await secure.deleteItemAsync(key);
  } catch {
    // Best-effort cleanup of a missing/invalid secret.
  }
}

async function restoreSecret(
  secure: SecureStorePort,
  key: string,
  previous: string | null | undefined
): Promise<void> {
  // `undefined`: the old value could not be read, so do not destroy anything.
  if (previous === undefined) return;
  try {
    if (previous === null) await secure.deleteItemAsync(key);
    else await secure.setItemAsync(key, previous);
  } catch {
    // Caller is already handling a failed save; surface the original error.
  }
}

async function restorePointer(
  storage: AsyncStoragePort,
  previous: string | null | undefined
): Promise<void> {
  if (previous === undefined) return;
  try {
    if (previous === null) await storage.removeItem(SERVER_POINTER_STORAGE_KEY);
    else await storage.setItem(SERVER_POINTER_STORAGE_KEY, previous);
  } catch {
    // Best-effort rollback.
  }
}

/**
 * Validate (ping) first, then write the secret to SecureStore and only after
 * that the non-secret pointer to AsyncStorage. Any failure rolls both stores
 * back to their previous values.
 */
export async function saveServerProfile(
  deps: ServerPersistenceDeps,
  profile: ServerProfile,
  options: SaveServerOptions = {}
): Promise<ServerProfile> {
  const normalized = buildServerProfile(
    {
      id: normalizeServerId(profile.pointer.id),
      url: profile.pointer.url,
      localURL: profile.pointer.localURL ?? null,
      authKind: profile.pointer.authKind,
      bitrate: profile.pointer.bitrate,
      username: profile.secret.kind === "password" ? profile.secret.username : null,
      password: profile.secret.kind === "password" ? profile.secret.password : null,
      apiKey: profile.secret.kind === "apiKey" ? profile.secret.apiKey : null,
      legacyPasswordAuth:
        profile.secret.kind === "password"
          ? profile.secret.legacyPasswordAuth === true
          : false,
    },
    profile.pointer.id
  );

  if (profile.pointer.lanPin && normalized.pointer.localURL) {
    normalized.pointer.lanPin = profile.pointer.lanPin;
  }

  if (options.validate) {
    await options.validate(normalized);
  }

  const key = secretStoreKey(normalized.pointer.id);
  const [previousPointer, previousSecret] = await Promise.all([
    deps.storage.getItem(SERVER_POINTER_STORAGE_KEY).catch(() => undefined),
    deps.secure.getItemAsync(key).catch(() => undefined),
  ]);

  try {
    await deps.secure.setItemAsync(key, serializeServerSecret(normalized.secret));
  } catch (err) {
    await restoreSecret(deps.secure, key, previousSecret);
    throw err;
  }

  try {
    await deps.storage.setItem(
      SERVER_POINTER_STORAGE_KEY,
      JSON.stringify(normalized.pointer)
    );
  } catch (err) {
    await restoreSecret(deps.secure, key, previousSecret);
    await restorePointer(deps.storage, previousPointer);
    throw err;
  }

  return normalized;
}

/** Persist a refreshed LAN pin without rewriting the secret. */
export async function saveLanPin(
  storage: AsyncStoragePort,
  pointer: ServerPointer
): Promise<void> {
  const current = parseServerPointer(await storage.getItem(SERVER_POINTER_STORAGE_KEY));
  if (!current || current.id !== pointer.id || current.lanPin === pointer.lanPin) return;
  await storage.setItem(
    SERVER_POINTER_STORAGE_KEY,
    JSON.stringify({ ...current, lanPin: pointer.lanPin })
  );
}

/** Convenience wrapper for the connection form: validate input, ping, persist. */
export async function connectAndSaveServer(
  deps: ServerPersistenceDeps,
  input: ServerFormInput,
  options: SaveServerOptions = {}
): Promise<ServerProfile> {
  const profile = buildServerProfile(input);
  return saveServerProfile(deps, profile, options);
}

/** Disconnect: clear secret + pointer and advance the logout revision. */
export async function clearServerProfile(
  deps: ServerPersistenceDeps,
  activeId?: string | null
): Promise<void> {
  bumpLogoutRevision();
  const raw = await deps.storage.getItem(SERVER_POINTER_STORAGE_KEY).catch((error) => {
    if (!activeId) throw error;
    return null;
  });
  const ids = new Set([activeId, parseServerPointer(raw)?.id]);
  // Keep the pointer until deletion succeeds so a failed logout can be retried.
  for (const id of ids) {
    if (id) await deps.secure.deleteItemAsync(secretStoreKey(id));
  }
  await deps.storage.removeItem(SERVER_POINTER_STORAGE_KEY);
}

/** Small observable facade used by the app bootstrap and offline queue. */
export class ServerProfileStore {
  private listeners = new Set<PointerListener>();
  private revision = 0;

  constructor(private readonly deps: ServerPersistenceDeps) {}

  getRevision(): number {
    return this.revision;
  }

  subscribe(listener: PointerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(pointer: ServerPointer | null): void {
    this.revision += 1;
    for (const listener of this.listeners) listener(pointer);
  }

  async load(): Promise<ServerProfile | null> {
    return loadServerProfile(this.deps);
  }

  async save(
    profile: ServerProfile,
    options: SaveServerOptions = {}
  ): Promise<ServerProfile> {
    const saved = await saveServerProfile(this.deps, profile, options);
    this.emit(saved.pointer);
    return saved;
  }

  async connectAndSave(
    input: ServerFormInput,
    options: SaveServerOptions = {}
  ): Promise<ServerProfile> {
    const saved = await connectAndSaveServer(this.deps, input, options);
    this.emit(saved.pointer);
    return saved;
  }

  async clear(): Promise<void> {
    await clearServerProfile(this.deps);
    this.emit(null);
  }
}
