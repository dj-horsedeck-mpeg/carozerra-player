import { useEffect, useId, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { ClipPath, Defs, G, Path, Rect } from "react-native-svg";
import { measurePixelText } from "@carozerra/faceplate/mobile";

import type { PlaybackSnapshot } from "../playback/controller";
import { computeTickerOffset } from "./controller";
import {
  OelClipSession,
  OelFrameScheduler,
  buildPixelTextPath,
  oelFrameIndex,
} from "./frames";

export interface OelProps {
  readonly session: OelClipSession;
  readonly snapshot: Readonly<PlaybackSnapshot>;
  readonly active: boolean;
  readonly width: number;
  readonly height: number;
}

function formatTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

function currentTrackText(snapshot: Readonly<PlaybackSnapshot>): string {
  if (!snapshot.currentId) return "CAROZERRA - LOCAL OR CONNECT SERVER";
  const entry = snapshot.current;
  if (!entry) return "CAROZERRA";
  const artists = entry.track.artists.length
    ? entry.track.artists.join(", ")
    : "UNKNOWN ARTIST";
  const text = `${entry.track.title || "UNTITLED"} - ${artists}`;
  return text.length > 96 ? `${text.slice(0, 93)}...` : text;
}

function statusText(snapshot: Readonly<PlaybackSnapshot>): string {
  const mode = snapshot.error
    ? "ERROR"
    : snapshot.buffering
      ? "BUFFER"
      : snapshot.playing
        ? "PLAY"
        : snapshot.currentId
          ? "PAUSE"
          : "STOP";
  const progress = `${formatTime(snapshot.position)}/${formatTime(snapshot.duration)}`;
  return `${mode} ${progress}${snapshot.shuffle ? " RDM" : ""}`;
}

export function Oel(props: OelProps) {
  const { session, snapshot, active, width, height } = props;
  const [elapsedMs, setElapsedMs] = useState(0);
  const clipId = `oel-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;

  useEffect(() => {
    setElapsedMs(0);
    if (!active) return;
    const scheduler = new OelFrameScheduler({
      fps: 1000 / session.frameDurationMs,
      onFrame: (elapsed) => setElapsedMs(elapsed),
    });
    scheduler.start();
    return () => {
      scheduler.dispose();
    };
  }, [session, active]);

  const frameIndex = oelFrameIndex(
    elapsedMs,
    session.frameCount,
    session.frameDurationMs,
    15
  );
  const layers = useMemo(() => session.getFrameLayers(frameIndex), [session, frameIndex]);

  const tickerText = currentTrackText(snapshot);
  const tickerPath = useMemo(
    () => buildPixelTextPath(tickerText),
    [tickerText]
  );
  const tickerWidth = useMemo(
    () => measurePixelText(tickerText, 1),
    [tickerText]
  );
  const tickerX = Math.round(
    computeTickerOffset(elapsedMs, tickerWidth, 256, 28, 18)
  );

  const hudStatus = statusText(snapshot);
  const statusPath = useMemo(() => buildPixelTextPath(hudStatus), [hudStatus]);

  return (
    <View style={[styles.root, { width, height }]} pointerEvents="none">
      <Svg
        width={width}
        height={height}
        viewBox="0 0 256 64"
        preserveAspectRatio="xMidYMid meet"
      >
        <Defs>
          <ClipPath id={`${clipId}-top`}>
            <Rect x={0} y={0} width={256} height={10} />
          </ClipPath>
          <ClipPath id={`${clipId}-bottom`}>
            <Rect x={0} y={53} width={256} height={11} />
          </ClipPath>
        </Defs>
        <Rect x={0} y={0} width={256} height={64} fill="#020508" />
        {layers.map((layer) => (
          <Path key={layer.intensity} d={layer.path} fill={layer.color} />
        ))}
        <Rect x={0} y={0} width={256} height={10} fill="#000000" />
        <Rect x={0} y={53} width={256} height={11} fill="#000000" />
        {tickerPath ? (
          <G clipPath={`url(#${clipId}-top)`}>
            <G transform={`translate(${tickerX}, 2)`}>
              <Path d={tickerPath} fill="#7ce8fa" />
            </G>
          </G>
        ) : null}
        {statusPath ? (
          <G clipPath={`url(#${clipId}-bottom)`}>
            <G transform="translate(2, 55)">
              <Path d={statusPath} fill="#d4fbff" />
            </G>
            {session.fallback ? (
              <Rect x={246} y={55} width={6} height={6} fill="#1ea4c2" />
            ) : null}
          </G>
        ) : null}
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    backgroundColor: "#020508",
    overflow: "hidden",
  },
});
