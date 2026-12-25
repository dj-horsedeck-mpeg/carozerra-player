import {
  OfflineCancelledError,
  normalizeAudioFormat,
  type AudioDownloadRequest,
  type AudioIdentityExpectation,
  type DownloadProgress,
  type DownloadTaskHandle,
  type OfflineFileStore,
} from "./files";
import {
  normalizeBitrate,
  type StreamBitrate,
} from "../server/profile";
import type { AsyncStoragePort } from "../server/persistence";

export const OFFLINE_QUEUE_STORAGE_KEY = "carozerra.mobile.offline.queue.v1";

function cacheId(id: string, format?: string, quality: StreamBitrate = "original") {
  return JSON.stringify([id, normalizeAudioFormat(format), quality]);
}

export type OfflineJobState = "queued" | "downloading" | "ready" | "failed";

/**
 * Only these fields are persisted. No signed URLs, auth headers, salts,
 * cookies or resume blobs are ever written to disk.
 */
export interface OfflineQueueRecord {
  serverId: string;
  trackId: string;
  quality: StreamBitrate;
  state: OfflineJobState;
  bytes: number;
  relativePath: string;
  /** In-memory only; sanitized failure reason for the UI. */
  error?: string;
}

export interface OfflineResolvedRequest {
  request: AudioDownloadRequest;
  expectedBytes?: number;
  expectedFormat?: string;
  identity?: AudioIdentityExpectation;
}

export interface OfflineQueueDeps {
  storage: AsyncStoragePort;
  files: OfflineFileStore;
  /** Called immediately before each transfer to mint fresh credentials. */
  resolveRequest: (job: {
    serverId: string;
    trackId: string;
    quality: StreamBitrate;
  }) => Promise<OfflineResolvedRequest>;
  onChange?: (records: readonly OfflineQueueRecord[]) => void;
}

interface PersistedRecord {
  serverId: string;
  trackId: string;
  quality: StreamBitrate;
  state: OfflineJobState;
  bytes: number;
  relativePath: string;
}

interface PersistedQueue {
  version: 1;
  records: PersistedRecord[];
}

interface ActiveTransfer {
  key: string;
  cancelled: boolean;
  task: DownloadTaskHandle | null;
}

interface PendingEnqueue {
  serverId: string;
  trackId: string;
  quality?: StreamBitrate | number | string | null;
}

function jobKey(serverId: string, trackId: string): string {
  return `${serverId}\u0000${trackId}`;
}

function redactError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message
    .replace(/([?&](?:u|t|s|p|apiKey|password|token)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/enc:[0-9a-f]+/gi, "enc:[redacted]")
    .replace(/([?&][^=\s&]+=[^&\s"']+)/g, "?[redacted]")
    .slice(0, 300);
}

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validId(value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text || text.length > 200 || hasControlCharacter(text)) {
    throw new Error("Invalid offline job identifier.");
  }
  return text;
}

function parsePersisted(raw: string | null): OfflineQueueRecord[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const queue = parsed as Partial<PersistedQueue>;
  if (queue.version !== 1 || !Array.isArray(queue.records)) return [];
  const out: OfflineQueueRecord[] = [];
  const seen = new Set<string>();
  for (const entry of queue.records) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as unknown as Record<string, unknown>;
    try {
      const serverId = validId(rec.serverId);
      const trackId = validId(rec.trackId);
      const key = jobKey(serverId, trackId);
      if (seen.has(key)) continue;
      const quality = normalizeBitrate(rec.quality);
      const rawState = rec.state;
      if (
        rawState !== "queued" &&
        rawState !== "downloading" &&
        rawState !== "ready" &&
        rawState !== "failed"
      ) {
        continue;
      }
      const relativePath =
        typeof rec.relativePath === "string" &&
        !rec.relativePath.includes("..") &&
        !rec.relativePath.includes("?") &&
        !rec.relativePath.includes("://") &&
        /^[A-Za-z0-9._/-]*$/.test(rec.relativePath)
          ? rec.relativePath
          : "";
      const bytes =
        typeof rec.bytes === "number" && Number.isFinite(rec.bytes)
          ? Math.max(0, Math.floor(rec.bytes))
          : 0;
      // Interrupted transfers are requeued on launch.
      const state: OfflineJobState =
        rawState === "downloading" ? "queued" : rawState;
      if (state === "ready" && !relativePath.startsWith("saved-library/")) {
        continue;
      }
      seen.add(key);
      out.push({
        serverId,
        trackId,
        quality,
        state,
        bytes: state === "queued" ? 0 : bytes,
        relativePath: state === "ready" ? relativePath : "",
      });
    } catch {
      // Ignore corrupt queue entries.
    }
  }
  return out;
}

/**
 * Single foreground offline download worker. One transfer runs at a time;
 * cancel/retry/delete and logout invalidation are serialized with state
 * transitions and persistence.
 */
export class OfflineQueue {
  private records: OfflineQueueRecord[] = [];
  private readonly listeners = new Set<
    (records: readonly OfflineQueueRecord[]) => void
  >();
  private readonly idleWaiters: Array<() => void> = [];
  private loaded = false;
  private pumping = false;
  private disposed = false;
  private lastProgressEmit = -Infinity;
  private readonly prefetches = new Map<string, {
    serverId: string; abort: AbortController; result: Promise<string>;
  }>();
  private active: ActiveTransfer | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private lastProgressPersist = 0;

  constructor(private readonly deps: OfflineQueueDeps) {}

  private snapshot(): OfflineQueueRecord[] {
    return this.records.map((record) => ({ ...record }));
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) listener(snap);
    this.deps.onChange?.(snap);
  }

  private persist(): Promise<void> {
    const payload: PersistedQueue = {
      version: 1,
      records: this.records.map((record) => ({
        serverId: record.serverId,
        trackId: record.trackId,
        quality: record.quality,
        state: record.state,
        bytes: record.bytes,
        relativePath: record.relativePath,
      })),
    };
    const json = JSON.stringify(payload);
    const next = this.persistChain
      .catch(() => {})
      .then(() => this.deps.storage.setItem(OFFLINE_QUEUE_STORAGE_KEY, json));
    this.persistChain = next;
    return next;
  }

  subscribe(listener: (records: readonly OfflineQueueRecord[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRecords(): readonly OfflineQueueRecord[] {
    return this.snapshot();
  }

  getRecord(serverId: string, trackId: string): OfflineQueueRecord | null {
    const found = this.records.find(
      (record) => record.serverId === serverId && record.trackId === trackId
    );
    return found ? { ...found } : null;
  }

  /** Load persisted jobs, requeue interrupted transfers and start the worker. */
  async start(): Promise<void> {
    if (this.loaded) return;
    const raw = await this.deps.storage
      .getItem(OFFLINE_QUEUE_STORAGE_KEY)
      .catch(() => null);
    this.records = parsePersisted(raw);
    this.loaded = true;
    const hadInterrupted =
      raw !== null &&
      /"state"\s*:\s*"downloading"/.test(raw);
    await this.persist().catch(() => {});
    this.emit();
    if (this.records.some((record) => record.state === "queued")) {
      this.kick();
    } else if (hadInterrupted) {
      // Records were normalized to queued above; kick above handles that.
    }
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      throw new Error("OfflineQueue.start() must be called before use.");
    }
  }

  async enqueue(input: PendingEnqueue): Promise<OfflineQueueRecord> {
    this.ensureLoaded();
    const serverId = validId(input.serverId);
    const trackId = validId(input.trackId);
    const quality = normalizeBitrate(input.quality ?? "original");
    const key = jobKey(serverId, trackId);
    const existing = this.records.find(
      (record) => jobKey(record.serverId, record.trackId) === key
    );
    if (existing) {
      if (existing.state === "ready" || existing.state === "downloading") {
        return { ...existing };
      }
      existing.quality = quality;
      existing.state = "queued";
      existing.bytes = 0;
      existing.relativePath = "";
      delete existing.error;
      await this.persist();
      this.emit();
      const snapshot = { ...existing };
      this.kick();
      return snapshot;
    }
    const record: OfflineQueueRecord = {
      serverId,
      trackId,
      quality,
      state: "queued",
      bytes: 0,
      relativePath: "",
    };
    this.records.push(record);
    await this.persist();
    this.emit();
    const snapshot = { ...record };
    this.kick();
    return snapshot;
  }

  async cancel(serverId: string, trackId: string): Promise<boolean> {
    this.ensureLoaded();
    const key = jobKey(serverId, trackId);
    const record = this.records.find(
      (entry) => jobKey(entry.serverId, entry.trackId) === key
    );
    if (!record) return false;
    if (record.state === "ready") {
      return this.delete(serverId, trackId);
    }
    this.records = this.records.filter(
      (entry) => jobKey(entry.serverId, entry.trackId) !== key
    );
    if (this.active?.key === key) {
      this.active.cancelled = true;
      try {
        this.active.task?.cancel();
      } catch {
        // Ignore cancellation race; result handling still removes the part.
      }
    }
    await this.persist();
    this.emit();
    return true;
  }

  async retry(serverId: string, trackId: string): Promise<boolean> {
    this.ensureLoaded();
    const record = this.records.find(
      (entry) => entry.serverId === serverId && entry.trackId === trackId
    );
    if (!record || record.state !== "failed") return false;
    record.state = "queued";
    record.bytes = 0;
    record.relativePath = "";
    delete record.error;
    await this.persist();
    this.emit();
    this.kick();
    return true;
  }

  async delete(serverId: string, trackId: string): Promise<boolean> {
    this.ensureLoaded();
    const key = jobKey(serverId, trackId);
    const record = this.records.find(
      (entry) => jobKey(entry.serverId, entry.trackId) === key
    );
    if (!record) return false;
    const relativePath = record.relativePath;
    this.records = this.records.filter(
      (entry) => jobKey(entry.serverId, entry.trackId) !== key
    );
    if (this.active?.key === key) {
      this.active.cancelled = true;
      try {
        this.active.task?.cancel();
      } catch {
        // Best-effort abort.
      }
    }
    if (relativePath) {
      await this.deps.files.removeRelative(relativePath).catch(() => {});
    }
    await this.persist();
    this.emit();
    return true;
  }

  /**
   * Logout/disconnect: invalidate pending jobs and purge the private
   * lookahead cache for this server. Explicitly saved ready files stay on disk
   * and remain listed so the user can delete them deliberately.
   */
  async purgeServer(serverId: string): Promise<void> {
    this.cancelPrefetches(serverId);
    this.ensureLoaded();
    const pendingKeys = new Set<string>();
    for (const record of this.records) {
      if (record.serverId !== serverId) continue;
      if (
        record.state === "queued" ||
        record.state === "downloading" ||
        record.state === "failed"
      ) {
        pendingKeys.add(jobKey(record.serverId, record.trackId));
      }
    }
    this.records = this.records.filter(
      (record) =>
        !(
          record.serverId === serverId &&
          (record.state === "queued" ||
            record.state === "downloading" ||
            record.state === "failed")
        )
    );
    if (this.active && pendingKeys.has(this.active.key)) {
      this.active.cancelled = true;
      try {
        this.active.task?.cancel();
      } catch {
        // Best-effort abort.
      }
    }
    await this.deps.files.purgeCache(serverId).catch(() => {});
    await this.persist();
    this.emit();
  }

  /** Prefer a verified saved file, then verified lookahead cache. */
  async resolveOfflineUri(
    serverId: string,
    trackId: string,
    preferredFormat?: string,
    quality?: StreamBitrate
  ): Promise<{ uri: string; kind: "saved" | "cache" } | null> {
    this.ensureLoaded();
    const record = this.records.find(
      (entry) =>
        entry.serverId === serverId &&
        entry.trackId === trackId &&
        entry.state === "ready"
    );
    if (record) {
      const saved = await this.deps.files.findVerifiedSaved(record.relativePath);
      if (saved) return { uri: saved, kind: "saved" };
    }
    const cached = await this.deps.files.findVerifiedCache(
      serverId,
      cacheId(trackId, preferredFormat, quality),
      preferredFormat
    );
    if (cached) return { uri: cached, kind: "cache" };
    return null;
  }

  /** Prefetch the lookahead track into the private cache. */
  async prefetchCache(input: {
    quality?: StreamBitrate;
    serverId: string;
    trackId: string;
    request: AudioDownloadRequest;
    expectedBytes?: number;
    expectedFormat?: string;
    identity?: AudioIdentityExpectation;
  }): Promise<string> {
    if (this.disposed) throw new OfflineCancelledError();
    const trackId = cacheId(input.trackId, input.expectedFormat, input.quality);
    const key = jobKey(input.serverId, trackId);
    const pending = this.prefetches.get(key);
    if (pending) return pending.result;
    const abort = new AbortController();
    const { signal } = abort;
    const result = (async () => {
      const existing = await this.deps.files.findVerifiedCache(input.serverId, trackId, input.expectedFormat);
      if (signal.aborted) throw new OfflineCancelledError();
      if (existing) return existing;
      const cached = await this.deps.files.downloadCache({
        ...input, trackId,
        isCancelled: () => signal.aborted,
        onTask: (task) => signal.addEventListener("abort", () => task.cancel(), { once: true }),
      });
      return cached.uri;
    })().finally(() => this.prefetches.delete(key));
    this.prefetches.set(key, { serverId: input.serverId, abort, result });
    return result;
  }

  cancelPrefetches(serverId?: string): void {
    for (const pending of this.prefetches.values()) {
      if (!serverId || pending.serverId === serverId) pending.abort.abort();
    }
  }

  private kick(): void {
    if (this.disposed) return;
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.disposed) return;
    this.pumping = true;
    try {
      while (!this.disposed) {
        const next = this.records.find((record) => record.state === "queued");
        if (!next) break;
        await this.process(next);
      }
    } finally {
      this.pumping = false;
      if (
        this.disposed ||
        (!this.active &&
          !this.records.some((record) => record.state === "queued"))
      ) {
        const waiters = this.idleWaiters.splice(0);
        for (const resolve of waiters) resolve();
      } else {
        this.kick();
      }
    }
  }

  private isCancelled(key: string): boolean {
    return Boolean(
      this.active && this.active.key === key && this.active.cancelled
    );
  }

  private async process(job: OfflineQueueRecord): Promise<void> {
    const key = jobKey(job.serverId, job.trackId);
    job.state = "downloading";
    job.bytes = 0;
    job.relativePath = "";
    delete job.error;
    await this.persist();
    this.emit();

    const active: ActiveTransfer = { key, cancelled: false, task: null };
    this.active = active;

    try {
      const resolved = await this.deps.resolveRequest({
        serverId: job.serverId,
        trackId: job.trackId,
        quality: job.quality,
      });
      if (
        active.cancelled ||
        this.isCancelled(key) ||
        !this.records.some((r) => jobKey(r.serverId, r.trackId) === key)
      ) {
        throw new OfflineCancelledError();
      }
      if (!resolved?.request?.url) {
        throw new Error("No live download URL available.");
      }

      const result = await this.deps.files.downloadSaved({
        serverId: job.serverId,
        trackId: job.trackId,
        request: resolved.request,
        expectedBytes: resolved.expectedBytes,
        expectedFormat: resolved.expectedFormat,
        identity: resolved.identity,
        isCancelled: () => active.cancelled || this.active?.key !== key,
        onTask: (task) => {
          active.task = task;
          if (active.cancelled) {
            try {
              task.cancel();
            } catch {
              // Best-effort abort.
            }
          }
        },
        onProgress: (progress: DownloadProgress) => {
          if (active.cancelled) return;
          const current = this.records.find(
            (record) => jobKey(record.serverId, record.trackId) === key
          );
          if (!current) return;
          current.bytes = Math.max(0, Math.floor(progress.bytes));
          const now = Date.now();
          if (now - this.lastProgressEmit >= 250) {
            this.lastProgressEmit = now;
            this.emit();
          }
          if (now - this.lastProgressPersist >= 500) {
            this.lastProgressPersist = now;
            void this.persist().catch(() => {});
          }
        },
      });

      if (active.cancelled || !this.records.some((r) =>
        jobKey(r.serverId, r.trackId) === key
      )) {
        await this.deps.files
          .removeRelative(result.relativePath)
          .catch(() => {});
        return;
      }

      job.state = "ready";
      job.bytes = result.bytes;
      job.relativePath = result.relativePath;
      delete job.error;
      await this.persist();
      this.emit();
    } catch (err) {
      if (active.cancelled || err instanceof OfflineCancelledError) {
        return;
      }
      if (!this.records.some((r) => jobKey(r.serverId, r.trackId) === key)) {
        return;
      }
      job.state = "failed";
      job.bytes = 0;
      job.relativePath = "";
      job.error = redactError(err);
      await this.persist().catch(() => {});
      this.emit();
    } finally {
      if (this.active === active) this.active = null;
    }
  }

  /** Resolves once no transfer is active and no queued jobs remain. */
  whenIdle(): Promise<void> {
    if (
      !this.pumping &&
      !this.active &&
      !this.records.some((record) => record.state === "queued")
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelPrefetches();
    if (this.active) {
      this.active.cancelled = true;
      try {
        this.active.task?.cancel();
      } catch {
        // Best-effort abort on teardown.
      }
    }
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
    this.listeners.clear();
  }
}
