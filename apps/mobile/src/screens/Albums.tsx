import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type {
  UnifiedPlaylist,
  UnifiedTrack,
} from "@carozerra/core/mobile";

import type { AlbumSection } from "../library/catalog";
import {
  useMobileRuntimeState,
  type MobileRuntime,
} from "../playback/bootstrap";

export interface AlbumsScreenProps {
  readonly runtime: MobileRuntime;
}

const SECTIONS: ReadonlyArray<readonly [AlbumSection, string]> = [
  ["newest", "Newest"],
  ["recent", "Recent"],
  ["frequent", "Frequent"],
  ["highest", "Top rated"],
  ["alphabeticalByName", "A–Z"],
  ["starred", "Starred"],
];

function formatDuration(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function AlbumsScreen(props: AlbumsScreenProps) {
  const { runtime } = props;
  const runtimeState = useMobileRuntimeState(runtime);
  const [section, setSection] = useState<AlbumSection>("newest");
  const [albums, setAlbums] = useState<UnifiedPlaylist[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<UnifiedPlaylist | null>(null);
  const [tracks, setTracks] = useState<UnifiedTrack[]>([]);
  const [trackCursor, setTrackCursor] = useState<string | null>(null);
  const [tracksLoading, setTracksLoading] = useState(false);
  const [tracksLoadingMore, setTracksLoadingMore] = useState(false);
  const [tracksError, setTracksError] = useState<string | null>(null);

  const serverAvailable = runtime.catalog.getCapabilities().hasSubsonic;

  const loadAlbums = useCallback(
    async (target: AlbumSection, cursor: string | null, append: boolean) => {
      if (!runtime.catalog.getCapabilities().hasSubsonic) {
        setAlbums([]);
        setNextCursor(null);
        setLoading(false);
        return;
      }
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const page = await runtime.listAlbumCollectionsPage(target, cursor, 25);
        setAlbums((prev) => (append ? [...prev, ...page.items] : page.items));
        setNextCursor(page.nextCursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (append) setLoadingMore(false);
        else setLoading(false);
      }
    },
    [runtime]
  );

  useEffect(() => {
    setSelected(null);
    setTracks([]);
    setTrackCursor(null);
    void loadAlbums(section, null, false);
  }, [loadAlbums, section, runtimeState.connection, runtimeState.serverId]);

  const openAlbum = async (album: UnifiedPlaylist) => {
    setSelected(album);
    setTracks([]);
    setTrackCursor(null);
    setTracksError(null);
    setTracksLoading(true);
    try {
      const page = await runtime.getCollectionTracks(album.id, null, 100);
      setTracks(page.items);
      setTrackCursor(page.nextCursor);
    } catch (err) {
      setTracksError(err instanceof Error ? err.message : String(err));
    } finally {
      setTracksLoading(false);
    }
  };

  const loadMoreTracks = async () => {
    if (!selected || !trackCursor || tracksLoadingMore) return;
    setTracksLoadingMore(true);
    try {
      const page = await runtime.getCollectionTracks(selected.id, trackCursor, 100);
      setTracks((prev) => [...prev, ...page.items]);
      setTrackCursor(page.nextCursor);
    } catch (err) {
      setTracksError(err instanceof Error ? err.message : String(err));
    } finally {
      setTracksLoadingMore(false);
    }
  };

  const playTrack = (index: number) => {
    if (!tracks.length) return;
    void runtime.queueAndPlay(tracks, index).catch((err) => {
      setTracksError(err instanceof Error ? err.message : String(err));
    });
  };

  const saveTrack = (track: UnifiedTrack) => {
    if (!runtimeState.canSaveDownloads || track.source !== "subsonic") return;
    void runtime.enqueueDownload(track).catch((err) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  };

  if (selected) {
    const header = (
      <View style={styles.detailHeader}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to albums"
          onPress={() => {
            setSelected(null);
            setTracks([]);
            setTracksError(null);
          }}
          style={styles.backButton}
        >
          <Text style={styles.backText}>‹ Albums</Text>
        </Pressable>
        <Text style={styles.detailTitle} numberOfLines={2}>
          {selected.name}
        </Text>
        <Text style={styles.detailMeta}>
          {selected.subtitle ?? `${selected.trackCount} songs`}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Play ${selected.name}`}
          disabled={!tracks.length}
          onPress={() => playTrack(0)}
          style={[styles.playAllButton, !tracks.length && styles.disabled]}
        >
          <Text style={styles.playAllText}>Play all</Text>
        </Pressable>
        {tracksError ? <Text style={styles.error}>{tracksError}</Text> : null}
      </View>
    );

    return (
      <View style={styles.root}>
        {tracksLoading ? (
          <View style={styles.center}>
            <ActivityIndicator color="#4bd8f2" />
            <Text style={styles.muted}>Loading tracks…</Text>
          </View>
        ) : (
          <FlatList
            data={tracks}
            keyExtractor={(item, index) => `${item.id}:${index}`}
            ListHeaderComponent={header}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <Text style={styles.empty}>This album has no playable tracks.</Text>
            }
            renderItem={({ item, index }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Play ${item.title}`}
                disabled={!item.playable}
                onPress={() => playTrack(index)}
                style={[styles.trackRow, !item.playable && styles.disabled]}
              >
                <View style={styles.trackMeta}>
                  <Text style={styles.trackTitle} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.trackSubtitle} numberOfLines={1}>
                    {item.artists.length ? item.artists.join(", ") : "Unknown artist"}
                  </Text>
                </View>
                <Text style={styles.duration}>{formatDuration(item.durationMs)}</Text>
                {runtimeState.canSaveDownloads && item.source === "subsonic" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Save ${item.title} offline`}
                    onPress={() => saveTrack(item)}
                    style={styles.saveButton}
                  >
                    <Text style={styles.saveText}>Save</Text>
                  </Pressable>
                ) : null}
              </Pressable>
            )}
            onEndReachedThreshold={0.4}
            onEndReached={() => void loadMoreTracks()}
            ListFooterComponent={
              tracksLoadingMore ? (
                <ActivityIndicator color="#4bd8f2" style={styles.footerSpinner} />
              ) : null
            }
          />
        )}
      </View>
    );
  }

  if (!serverAvailable) {
    return (
      <View style={styles.root}>
        <Text style={styles.heading}>Albums</Text>
        <View style={styles.center}>
          <Text style={styles.emptyTitle}>Connect a server to browse albums</Text>
          <Text style={styles.empty}>
            Local-only mode keeps imported files available in the Local tab. Connect your OpenSubsonic server in Settings for album browsing.
          </Text>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <Text style={styles.heading}>Albums</Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.sectionRow}
      >
        {SECTIONS.map(([value, label]) => (
          <Pressable
            key={value}
            accessibilityRole="button"
            accessibilityLabel={`Albums by ${label}`}
            accessibilityState={{ selected: section === value }}
            onPress={() => setSection(value)}
            style={[styles.chip, section === value && styles.chipActive]}
          >
            <Text style={[styles.chipText, section === value && styles.chipTextActive]}>
              {label}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#4bd8f2" />
          <Text style={styles.muted}>Loading albums…</Text>
        </View>
      ) : (
        <FlatList
          data={albums}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={
            <Text style={styles.empty}>No albums found in this section.</Text>
          }
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open album ${item.name}`}
              onPress={() => void openAlbum(item)}
              style={styles.albumRow}
            >
              <View style={styles.albumArt}>
                <Text style={styles.albumArtText}>ALB</Text>
              </View>
              <View style={styles.trackMeta}>
                <Text style={styles.trackTitle} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={styles.trackSubtitle} numberOfLines={1}>
                  {item.subtitle ?? `${item.trackCount} songs`}
                </Text>
              </View>
              <Text style={styles.chevron}>›</Text>
            </Pressable>
          )}
          onEndReachedThreshold={0.4}
          onEndReached={() => {
            if (nextCursor && !loadingMore) {
              void loadAlbums(section, nextCursor, true);
            }
          }}
          ListFooterComponent={
            loadingMore ? (
              <ActivityIndicator color="#4bd8f2" style={styles.footerSpinner} />
            ) : null
          }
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
    paddingBottom: 6,
  },
  sectionRow: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 7,
  },
  chip: {
    borderWidth: 1,
    borderColor: "#2e4050",
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: "#121c26",
  },
  chipActive: {
    backgroundColor: "#0d4d5f",
    borderColor: "#3dd8f2",
  },
  chipText: {
    color: "#9cb4c4",
    fontSize: 12,
    fontWeight: "600",
  },
  chipTextActive: {
    color: "#d9fbff",
  },
  listContent: {
    paddingHorizontal: 14,
    paddingBottom: 24,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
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
    marginVertical: 8,
  },
  emptyTitle: {
    color: "#d9f4fc",
    fontSize: 16,
    fontWeight: "700",
    textAlign: "center",
  },
  empty: {
    color: "#8198a8",
    fontSize: 12,
    lineHeight: 18,
    textAlign: "center",
  },
  albumRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
    paddingVertical: 11,
    paddingHorizontal: 8,
    borderBottomColor: "#1d2a36",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  albumArt: {
    width: 42,
    height: 42,
    borderRadius: 6,
    backgroundColor: "#16242f",
    borderColor: "#355064",
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  albumArtText: {
    color: "#7edff2",
    fontSize: 9,
    fontWeight: "800",
    letterSpacing: 0.5,
  },
  trackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingVertical: 11,
    paddingHorizontal: 8,
    borderBottomColor: "#1d2a36",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  trackMeta: {
    flex: 1,
    minWidth: 0,
  },
  trackTitle: {
    color: "#e8f8fd",
    fontSize: 14,
    fontWeight: "700",
  },
  trackSubtitle: {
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
    color: "#5b7789",
    fontSize: 22,
    paddingHorizontal: 4,
  },
  detailHeader: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 10,
  },
  backButton: {
    alignSelf: "flex-start",
    paddingVertical: 6,
    paddingRight: 10,
  },
  backText: {
    color: "#67d8ee",
    fontSize: 13,
    fontWeight: "700",
  },
  detailTitle: {
    color: "#eefbff",
    fontSize: 21,
    fontWeight: "800",
    marginTop: 4,
  },
  detailMeta: {
    color: "#8da6b6",
    fontSize: 12,
    marginTop: 4,
  },
  playAllButton: {
    alignSelf: "flex-start",
    marginTop: 10,
    backgroundColor: "#0e5d72",
    borderColor: "#2bc7e4",
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  playAllText: {
    color: "#e9fcff",
    fontSize: 12,
    fontWeight: "800",
  },
  footerSpinner: {
    marginVertical: 14,
  },
  disabled: {
    opacity: 0.4,
  },
});
