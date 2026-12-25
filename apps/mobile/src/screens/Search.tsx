import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type {
  UnifiedPlaylist,
  UnifiedTrack,
} from "@carozerra/core/mobile";

import {
  useMobileRuntimeState,
  type MobileRuntime,
} from "../playback/bootstrap";

export interface SearchScreenProps {
  readonly runtime: MobileRuntime;
  readonly query: string;
  readonly onQueryChange: (value: string) => void;
}

type ResultRow =
  | { readonly key: string; readonly kind: "playlist"; readonly playlist: UnifiedPlaylist }
  | { readonly key: string; readonly kind: "track"; readonly track: UnifiedTrack; readonly index: number };

function formatDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function SearchScreen(props: SearchScreenProps) {
  const { runtime, query, onQueryChange } = props;
  const runtimeState = useMobileRuntimeState(runtime);
  const [tracks, setTracks] = useState<UnifiedTrack[]>([]);
  const [playlists, setPlaylists] = useState<UnifiedPlaylist[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    const term = query.trim();
    const generation = ++generationRef.current;
    if (!term) {
      setTracks([]);
      setPlaylists([]);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    const timer = setTimeout(() => {
      void runtime
        .searchLibrary(term, undefined, null, 50)
        .then((result) => {
          if (generation !== generationRef.current) return;
          setTracks(result.tracks.items);
          setPlaylists(result.playlists.items);
          setError(null);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (generation !== generationRef.current) return;
          setError(err instanceof Error ? err.message : String(err));
          setTracks([]);
          setPlaylists([]);
          setLoading(false);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      generationRef.current += 1;
    };
  }, [
    query,
    runtime,
    runtimeState.connection,
    runtimeState.serverId,
    runtimeState.localRevision,
  ]);

  const rows = useMemo<ResultRow[]>(() => {
    const out: ResultRow[] = [];
    playlists.forEach((playlist, index) => {
      out.push({ key: `pl:${playlist.id}:${index}`, kind: "playlist", playlist });
    });
    tracks.forEach((track, index) => {
      out.push({
        key: `tr:${track.id}:${index}`,
        kind: "track",
        track,
        index,
      });
    });
    return out;
  }, [playlists, tracks]);

  const playTrack = (index: number) => {
    if (!tracks.length) return;
    void runtime.queueAndPlay(tracks, index).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  const playPlaylist = async (playlist: UnifiedPlaylist) => {
    setError(null);
    try {
      const page = await runtime.getCollectionTracks(playlist.id, null, 200);
      const playable = page.items.filter((track) => track.playable);
      if (!playable.length) {
        setError("That collection has no playable tracks.");
        return;
      }
      await runtime.queueAndPlay(playable, 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const saveTrack = (track: UnifiedTrack) => {
    if (!runtimeState.canSaveDownloads || track.source !== "subsonic") return;
    void runtime.enqueueDownload(track).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <View style={styles.root}>
      <Text style={styles.heading}>Search</Text>
      <View style={styles.searchBox}>
        <TextInput
          accessibilityLabel="Search library"
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="Tracks, artists, albums, playlists"
          placeholderTextColor="#667d8f"
          returnKeyType="search"
          value={query}
          onChangeText={onQueryChange}
          style={styles.input}
        />
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#4bd8f2" />
          <Text style={styles.muted}>Searching…</Text>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(item) => item.key}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <Text style={styles.empty}>
              {query.trim()
                ? "No matching tracks or playlists."
                : "Search your local imports and connected server library."}
            </Text>
          }
          renderItem={({ item }) => {
            if (item.kind === "playlist") {
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Play playlist ${item.playlist.name}`}
                  onPress={() => void playPlaylist(item.playlist)}
                  style={styles.row}
                >
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>PL</Text>
                  </View>
                  <View style={styles.meta}>
                    <Text style={styles.title} numberOfLines={1}>
                      {item.playlist.name}
                    </Text>
                    <Text style={styles.subtitle} numberOfLines={1}>
                      {item.playlist.subtitle ?? `${item.playlist.trackCount} songs`}
                    </Text>
                  </View>
                  <Text style={styles.chevron}>▶</Text>
                </Pressable>
              );
            }
            const track = item.track;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Play ${track.title}`}
                disabled={!track.playable}
                onPress={() => playTrack(item.index)}
                style={[styles.row, !track.playable && styles.disabled]}
              >
                <View style={styles.meta}>
                  <Text style={styles.title} numberOfLines={1}>
                    {track.title}
                  </Text>
                  <Text style={styles.subtitle} numberOfLines={1}>
                    {track.artists.length ? track.artists.join(", ") : "Unknown artist"}
                    {track.album ? ` · ${track.album}` : ""}
                  </Text>
                </View>
                <Text style={styles.duration}>{formatDuration(track.durationMs)}</Text>
                {runtimeState.canSaveDownloads && track.source === "subsonic" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Save ${track.title} offline`}
                    onPress={() => saveTrack(track)}
                    style={styles.saveButton}
                  >
                    <Text style={styles.saveText}>Save</Text>
                  </Pressable>
                ) : null}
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
  searchBox: {
    paddingHorizontal: 14,
    paddingBottom: 8,
  },
  input: {
    backgroundColor: "#111923",
    borderColor: "#2b3b4b",
    borderWidth: 1,
    borderRadius: 10,
    color: "#eefbff",
    fontSize: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  listContent: {
    paddingHorizontal: 14,
    paddingBottom: 24,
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
  error: {
    color: "#ff9e9e",
    fontSize: 12,
    marginHorizontal: 16,
    marginBottom: 8,
  },
  empty: {
    color: "#8198a8",
    fontSize: 12,
    lineHeight: 18,
    textAlign: "center",
    paddingVertical: 34,
    paddingHorizontal: 18,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingVertical: 11,
    paddingHorizontal: 8,
    borderBottomColor: "#1d2a36",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  badge: {
    width: 34,
    height: 34,
    borderRadius: 7,
    backgroundColor: "#102c38",
    borderColor: "#1e5062",
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    color: "#6ce3f8",
    fontSize: 10,
    fontWeight: "800",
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
  duration: {
    color: "#6f8797",
    fontSize: 11,
    minWidth: 36,
    textAlign: "right",
  },
  saveButton: {
    borderWidth: 1,
    borderColor: "#2d6d7e",
    backgroundColor: "#102c37",
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  saveText: {
    color: "#81e5f6",
    fontSize: 10,
    fontWeight: "800",
  },
  chevron: {
    color: "#66d8ed",
    fontSize: 11,
    paddingHorizontal: 5,
  },
  disabled: {
    opacity: 0.4,
  },
});
