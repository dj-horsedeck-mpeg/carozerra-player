import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { UnifiedTrack } from "@carozerra/core/mobile";

import type { StoredLocalTrack } from "../library/local";
import {
  useMobileRuntimeState,
  type MobileRuntime,
} from "../playback/bootstrap";

export interface LocalScreenProps {
  readonly runtime: MobileRuntime;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function LocalScreen(props: LocalScreenProps) {
  const { runtime } = props;
  const runtimeState = useMobileRuntimeState(runtime);
  const [stored, setStored] = useState<StoredLocalTrack[]>([]);
  const [unified, setUnified] = useState<UnifiedTrack[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [tracks, page] = await Promise.all([
        runtime.listStoredLocalTracks(),
        runtime.getLocalTracksPage(null, 500),
      ]);
      setStored([...tracks]);
      setUnified(page.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [runtime]);

  useEffect(() => {
    void reload();
  }, [reload, runtimeState.localRevision]);

  const unifiedById = useMemo(() => {
    const map = new Map<string, UnifiedTrack>();
    for (const track of unified) map.set(track.id, track);
    return map;
  }, [unified]);

  const playableTracks = useMemo(
    () =>
      stored
        .map((item) => unifiedById.get(`file:${item.id}`))
        .filter((track): track is UnifiedTrack => Boolean(track?.playable)),
    [stored, unifiedById]
  );

  const handleImport = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await runtime.importLocalTrack();
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (item: StoredLocalTrack) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await runtime.removeLocalTrack(item.id);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const playStored = (item: StoredLocalTrack) => {
    const index = playableTracks.findIndex((track) => track.id === `file:${item.id}`);
    if (index < 0) return;
    void runtime.queueAndPlay(playableTracks, index).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  const playAll = () => {
    if (!playableTracks.length) return;
    void runtime.queueAndPlay(playableTracks, 0).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <View style={styles.root}>
      <Text style={styles.heading}>Local files</Text>
      <View style={styles.actionBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Import local audio"
          disabled={busy}
          onPress={() => void handleImport()}
          style={[styles.primaryButton, busy && styles.disabled]}
        >
          <Text style={styles.primaryButtonText}>
            {busy ? "Working…" : "Import audio"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Play all local audio"
          disabled={!playableTracks.length}
          onPress={playAll}
          style={[styles.secondaryButton, !playableTracks.length && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Play all</Text>
        </Pressable>
      </View>
      <Text style={styles.hint}>
        Files are copied into app-owned storage; titles are derived from filenames and audio tags are not edited.
      </Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#4bd8f2" />
          <Text style={styles.muted}>Loading local files…</Text>
        </View>
      ) : (
        <FlatList
          data={stored}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={
            <View style={styles.emptyBox}>
              <Text style={styles.emptyTitle}>No local audio yet</Text>
              <Text style={styles.empty}>
                Works offline without an account. Import MP3, M4A, AAC, FLAC, WAV, OGG, Opus, or AIFF files from this device.
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const playable = unifiedById.has(`file:${item.id}`);
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Play ${item.title}`}
                disabled={!playable}
                onPress={() => playStored(item)}
                style={[styles.row, !playable && styles.disabled]}
              >
                <View style={styles.formatBadge}>
                  <Text style={styles.formatText}>
                    {item.format.slice(0, 4).toUpperCase()}
                  </Text>
                </View>
                <View style={styles.meta}>
                  <Text style={styles.title} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.subtitle} numberOfLines={1}>
                    {item.artist} · {formatBytes(item.bytes)}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${item.title}`}
                  onPress={() => void handleRemove(item)}
                  style={styles.removeButton}
                >
                  <Text style={styles.removeText}>Remove</Text>
                </Pressable>
              </Pressable>
            );
          }}
        />
      )}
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
  actionBar: {
    flexDirection: "row",
    gap: 9,
    paddingHorizontal: 14,
  },
  primaryButton: {
    backgroundColor: "#0e5d72",
    borderColor: "#2bc7e4",
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  primaryButtonText: {
    color: "#e9fcff",
    fontSize: 12,
    fontWeight: "800",
  },
  secondaryButton: {
    backgroundColor: "#17222e",
    borderColor: "#314555",
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  secondaryButtonText: {
    color: "#bfe8f2",
    fontSize: 12,
    fontWeight: "700",
  },
  hint: {
    color: "#7890a1",
    fontSize: 11,
    lineHeight: 16,
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  error: {
    color: "#ff9e9e",
    fontSize: 12,
    marginHorizontal: 16,
    marginTop: 8,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 9,
    padding: 30,
  },
  muted: {
    color: "#91aab9",
    fontSize: 12,
  },
  listContent: {
    paddingHorizontal: 14,
    paddingTop: 8,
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
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 11,
    paddingHorizontal: 8,
    borderBottomColor: "#1d2a36",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  formatBadge: {
    width: 40,
    height: 34,
    borderRadius: 7,
    backgroundColor: "#102c38",
    borderColor: "#1e5062",
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  formatText: {
    color: "#70e0f4",
    fontSize: 8,
    fontWeight: "800",
    letterSpacing: 0.3,
  },
  meta: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    color: "#e8f8fd",
    fontSize: 14,
    fontWeight: "700",
  },
  subtitle: {
    color: "#8ea7b7",
    fontSize: 11,
    marginTop: 3,
  },
  removeButton: {
    borderWidth: 1,
    borderColor: "#5a3434",
    backgroundColor: "#281819",
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  removeText: {
    color: "#e6a5a5",
    fontSize: 10,
    fontWeight: "800",
  },
  disabled: {
    opacity: 0.4,
  },
});
