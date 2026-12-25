import { useMemo, useState } from "react";
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

import type { OfflineQueueRecord } from "../offline/queue";
import {
  useMobileRuntimeState,
  usePlaybackSnapshot,
  type MobileRuntime,
} from "../playback/bootstrap";

export interface DownloadsScreenProps {
  readonly runtime: MobileRuntime;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function stateLabel(record: OfflineQueueRecord): string {
  switch (record.state) {
    case "queued":
      return "Queued";
    case "downloading":
      return "Downloading";
    case "ready":
      return "Saved offline";
    case "failed":
      return "Failed";
  }
}

export function DownloadsScreen(props: DownloadsScreenProps) {
  const { runtime } = props;
  const runtimeState = useMobileRuntimeState(runtime);
  const snapshot = usePlaybackSnapshot(runtime);
  const [error, setError] = useState<string | null>(null);

  const titleByTrackId = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of snapshot.entries) {
      map.set(entry.track.id, entry.track.title);
    }
    return map;
  }, [snapshot.entries]);

  const act = async (operation: () => Promise<unknown>) => {
    setError(null);
    try {
      await operation();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const records = runtimeState.offline;

  return (
    <View style={styles.root}>
      <Text style={styles.heading}>Downloads</Text>
      {!runtimeState.canSaveDownloads ? (
        <View style={styles.warning}>
          <Text style={styles.warningTitle}>Saved downloads are disabled on this device</Text>
          <Text style={styles.warningBody}>
            On iOS this requires the Carozerra development build with the backup-exclusion module. Streaming and local files remain available in Expo Go.
          </Text>
        </View>
      ) : (
        <Text style={styles.hint}>
          Tap Save on a server track to queue it. Downloads run in the foreground, use fresh credentials, validate audio before saving, and keep partial data opaque until verified.
        </Text>
      )}
      {runtimeState.serverId ? (
        <Text style={styles.serverLine} numberOfLines={1}>
          Server: {runtimeState.serverLabel ?? runtimeState.serverId}
        </Text>
      ) : (
        <Text style={styles.serverLine}>Connect a server to save tracks offline.</Text>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <FlatList
        data={records}
        keyExtractor={(item) => `${item.serverId}:${item.trackId}`}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={styles.emptyTitle}>No downloads queued</Text>
            <Text style={styles.empty}>
              Saved tracks are partitioned by server. Logging out clears the server partition and its private cache.
            </Text>
          </View>
        }
        renderItem={({ item }) => {
          const title = titleByTrackId.get(item.trackId) ?? item.trackId;
          return (
            <View style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={styles.title} numberOfLines={1}>
                  {title}
                </Text>
                <Text style={[styles.badge, item.state === "failed" && styles.badgeError]}>
                  {stateLabel(item)}
                </Text>
              </View>
              <Text style={styles.meta}>
                {item.quality === "original"
                  ? "Original quality"
                  : `${item.quality} kbps MP3`}
                {item.bytes > 0 ? ` · ${formatBytes(item.bytes)}` : ""}
              </Text>
              {item.error ? (
                <Text style={styles.itemError} numberOfLines={2}>
                  {item.error}
                </Text>
              ) : null}
              <View style={styles.actions}>
                {item.state === "queued" || item.state === "downloading" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Cancel download of ${title}`}
                    onPress={() => void act(() => runtime.cancelDownload(item))}
                    style={styles.secondaryButton}
                  >
                    <Text style={styles.secondaryText}>Cancel</Text>
                  </Pressable>
                ) : null}
                {item.state === "failed" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Retry download of ${title}`}
                    onPress={() => void act(() => runtime.retryDownload(item))}
                    style={styles.primaryButton}
                  >
                    <Text style={styles.primaryText}>Retry</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Delete download of ${title}`}
                  onPress={() => void act(() => runtime.deleteDownload(item))}
                  style={styles.dangerButton}
                >
                  <Text style={styles.dangerText}>Delete</Text>
                </Pressable>
              </View>
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#0a0f15",
  },
  heading: {
    color: "#eefbff",
    fontSize: 22,
    fontWeight: "800",
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 8,
  },
  hint: {
    color: "#7890a1",
    fontSize: 11,
    lineHeight: 16,
    paddingHorizontal: 16,
  },
  serverLine: {
    color: "#7ad9ec",
    fontSize: 11,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  warning: {
    marginHorizontal: 14,
    marginBottom: 4,
    backgroundColor: "#241c12",
    borderColor: "#6b542d",
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
  },
  warningTitle: {
    color: "#ffd99c",
    fontSize: 13,
    fontWeight: "800",
  },
  warningBody: {
    color: "#c7ac82",
    fontSize: 11,
    lineHeight: 16,
    marginTop: 4,
  },
  error: {
    color: "#ff9e9e",
    fontSize: 12,
    marginHorizontal: 16,
    marginTop: 8,
  },
  listContent: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 24,
  },
  emptyBox: {
    paddingVertical: 34,
    paddingHorizontal: 18,
    alignItems: "center",
  },
  emptyTitle: {
    color: "#d9f4fc",
    fontSize: 16,
    fontWeight: "700",
    marginBottom: 6,
  },
  empty: {
    color: "#8198a8",
    fontSize: 12,
    lineHeight: 18,
    textAlign: "center",
  },
  card: {
    backgroundColor: "#111923",
    borderColor: "#253646",
    borderWidth: 1,
    borderRadius: 11,
    padding: 12,
    marginBottom: 9,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  title: {
    flex: 1,
    color: "#e8f8fd",
    fontSize: 14,
    fontWeight: "700",
  },
  badge: {
    color: "#7fe5f6",
    fontSize: 10,
    fontWeight: "800",
    backgroundColor: "#102c37",
    borderRadius: 7,
    overflow: "hidden",
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  badgeError: {
    color: "#ffb0b0",
    backgroundColor: "#321b1e",
  },
  meta: {
    color: "#8ca5b5",
    fontSize: 11,
    marginTop: 5,
  },
  itemError: {
    color: "#e8a0a0",
    fontSize: 11,
    marginTop: 5,
  },
  actions: {
    flexDirection: "row",
    gap: 8,
    marginTop: 10,
  },
  primaryButton: {
    backgroundColor: "#0e5d72",
    borderColor: "#2bc7e4",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  primaryText: {
    color: "#e9fcff",
    fontSize: 11,
    fontWeight: "800",
  },
  secondaryButton: {
    backgroundColor: "#17222e",
    borderColor: "#314555",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  secondaryText: {
    color: "#bfe8f2",
    fontSize: 11,
    fontWeight: "700",
  },
  dangerButton: {
    backgroundColor: "#281819",
    borderColor: "#5a3434",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  dangerText: {
    color: "#e6a5a5",
    fontSize: 11,
    fontWeight: "800",
  },
});
