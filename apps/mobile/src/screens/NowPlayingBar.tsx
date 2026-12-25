import { Pressable, StyleSheet, Text, View } from "react-native";

import {
  usePlaybackSnapshot,
  type MobileRuntime,
} from "../playback/bootstrap";

export interface NowPlayingBarProps {
  readonly runtime: MobileRuntime;
  readonly bottomInset?: number;
}

function formatTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

export function NowPlayingBar(props: NowPlayingBarProps) {
  const { runtime, bottomInset = 0 } = props;
  const snapshot = usePlaybackSnapshot(runtime);
  const current = snapshot.currentId
    ? snapshot.current ?? snapshot.entries.find((entry) => entry.id === snapshot.currentId)
    : undefined;
  const title = current?.track.title ?? "Nothing playing";
  const subtitle = current
    ? current.track.artists.length
      ? current.track.artists.join(", ")
      : "Unknown artist"
    : "Choose a track from your library";
  const progress =
    snapshot.duration > 0
      ? Math.max(0, Math.min(1, snapshot.position / snapshot.duration))
      : 0;
  const playLabel = snapshot.playing ? "Pause" : "Play";

  const run = (command: Parameters<typeof runtime.controller.dispatch>[0]) => {
    void runtime.controller.dispatch(command).catch(() => {});
  };

  return (
    <View style={[styles.root, { paddingBottom: Math.max(10, bottomInset) }]}>
      <View style={styles.progressTrack} pointerEvents="none">
        <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
      </View>
      <View style={styles.row}>
        <View style={styles.meta}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {subtitle}
          </Text>
          <Text style={styles.time}>
            {current
              ? `${formatTime(snapshot.position)} / ${formatTime(snapshot.duration)}`
              : "Ready"}
            {snapshot.error ? ` · ${snapshot.error}` : ""}
          </Text>
        </View>
        <View style={styles.controls}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Previous track"
            disabled={!snapshot.actions.canPrevious}
            onPress={() => run({ type: "previous" })}
            style={[styles.iconButton, !snapshot.actions.canPrevious && styles.disabled]}
          >
            <Text style={styles.iconText}>{"\u23ee"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={playLabel}
            disabled={
              snapshot.playing
                ? !snapshot.actions.canPause
                : !snapshot.actions.canPlay
            }
            onPress={() =>
              run({ type: snapshot.playing ? "pause" : "play" })
            }
            style={[
              styles.iconButton,
              styles.primaryButton,
              (snapshot.playing
                ? !snapshot.actions.canPause
                : !snapshot.actions.canPlay) && styles.disabled,
            ]}
          >
            <Text style={styles.iconText}>{snapshot.playing ? "\u23f8" : "\u25b6"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next track"
            disabled={!snapshot.actions.canNext}
            onPress={() => run({ type: "next" })}
            style={[styles.iconButton, !snapshot.actions.canNext && styles.disabled]}
          >
            <Text style={styles.iconText}>{"\u23ed"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={snapshot.shuffle ? "Random order on" : "Random order off"}
            accessibilityState={{ selected: snapshot.shuffle }}
            disabled={!snapshot.actions.canToggleShuffle}
            onPress={() => run({ type: "shuffle", enabled: !snapshot.shuffle })}
            style={[
              styles.iconButton,
              snapshot.shuffle && styles.activeButton,
              !snapshot.actions.canToggleShuffle && styles.disabled,
            ]}
          >
            <Text
              style={[
                styles.rdmText,
                snapshot.shuffle && styles.activeText,
              ]}
            >
              RDM
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    backgroundColor: "#10161d",
    borderTopColor: "#26323f",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    paddingHorizontal: 14,
  },
  progressTrack: {
    height: 3,
    borderRadius: 2,
    backgroundColor: "#222e3a",
    overflow: "hidden",
    marginBottom: 9,
  },
  progressFill: {
    height: 3,
    backgroundColor: "#39d5ef",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  meta: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    color: "#eefbff",
    fontSize: 15,
    fontWeight: "700",
  },
  subtitle: {
    color: "#9db7c7",
    fontSize: 12,
    marginTop: 2,
  },
  time: {
    color: "#6f8798",
    fontSize: 10,
    marginTop: 3,
  },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  iconButton: {
    minWidth: 38,
    minHeight: 40,
    paddingHorizontal: 8,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#1a2430",
    borderColor: "#2e3f50",
    borderWidth: 1,
  },
  primaryButton: {
    backgroundColor: "#0f5f73",
    borderColor: "#1aa9c7",
  },
  activeButton: {
    backgroundColor: "#0d4354",
    borderColor: "#38d9f5",
  },
  disabled: {
    opacity: 0.35,
  },
  iconText: {
    color: "#e6fbff",
    fontSize: 16,
    fontWeight: "700",
  },
  rdmText: {
    color: "#9ab3c3",
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.4,
  },
  activeText: {
    color: "#7cecff",
  },
});
