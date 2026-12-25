import { memo, useEffect, useMemo } from "react";
import {
  Image,
  Pressable,
  StyleSheet,
  View,
  type GestureResponderEvent,
} from "react-native";
import { SvgXml } from "react-native-svg";
import {
  activateKeepAwakeAsync,
  deactivateKeepAwake,
} from "expo-keep-awake";
import { buildMobileBezelSvg } from "@carozerra/faceplate/mobile";

import {
  usePlaybackSnapshot,
  type MobileRuntime,
} from "../playback/bootstrap";
import type { SkinAsset } from "../skins/import";
import { Oel } from "./Oel";
import {
  buildAccessibleTargets,
  computeDashboardLayout,
  controlAction,
  mapTouchToControl,
  type DashboardAction,
} from "./controller";
import { OelClipSession, createOelClipSession } from "./frames";

const KEEP_AWAKE_TAG = "carozerra-dashboard-landscape";
const Bezel = memo(SvgXml);

export interface DashboardProps {
  readonly runtime: MobileRuntime;
  readonly skin: SkinAsset | null;
  readonly width: number;
  readonly height: number;
  readonly foreground: boolean;
}

function dispatchSafely(
  runtime: MobileRuntime,
  action: DashboardAction
): void {
  if (action.kind !== "command") return;
  void runtime.controller.dispatch(action.command).catch(() => {});
}

export function Dashboard(props: DashboardProps) {
  const { runtime, skin, width, height, foreground } = props;
  const snapshot = usePlaybackSnapshot(runtime);
  const layout = useMemo(() => computeDashboardLayout(width, height), [width, height]);

  const bezelXml = useMemo(
    () => buildMobileBezelSvg({ rdmActive: snapshot.shuffle }),
    [snapshot.shuffle]
  );

  const clipSession = useMemo<OelClipSession>(() => {
    if (skin?.kind === "lkd") {
      return new OelClipSession(skin.clip);
    }
    return createOelClipSession(null);
  }, [skin]);

  useEffect(() => {
    return () => {
      // StrictMode may reuse this memoized session after effect cleanup.
      clipSession.clearCache();
    };
  }, [clipSession]);

  useEffect(() => {
    if (!foreground) return;
    void activateKeepAwakeAsync(KEEP_AWAKE_TAG).catch(() => {});
    return () => {
      void deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
    };
  }, [foreground]);

  const targets = useMemo(
    () => buildAccessibleTargets(layout, snapshot),
    [layout, snapshot]
  );

  const handleBackgroundPress = (event: GestureResponderEvent) => {
    const { locationX, locationY } = event.nativeEvent;
    const hit = mapTouchToControl(locationX, locationY, layout);
    if (!hit) return;
    dispatchSafely(runtime, controlAction(hit, snapshot));
  };

  return (
    <View style={[styles.root, { width, height }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dashboard touch surface"
        onPress={handleBackgroundPress}
        style={StyleSheet.absoluteFill}
      />
      <View
        pointerEvents="none"
        style={[styles.canvas, { width: layout.contentWidth, height: layout.contentHeight, left: layout.offsetX, top: layout.offsetY }]}
      >
        {skin?.kind === "image" ? (
          <Image
            source={{ uri: skin.uri }}
            style={StyleSheet.absoluteFill}
            resizeMode="contain"
          />
        ) : (
          <Bezel
            xml={bezelXml}
            width={layout.contentWidth}
            height={layout.contentHeight}
          />
        )}
        <View
          style={[
            styles.screenHost,
            {
              left: layout.screenRect.x - layout.offsetX,
              top: layout.screenRect.y - layout.offsetY,
              width: layout.screenRect.width,
              height: layout.screenRect.height,
            },
          ]}
        >
          <Oel
            session={clipSession}
            snapshot={snapshot}
            active={foreground}
            width={layout.screenRect.width}
            height={layout.screenRect.height}
          />
        </View>
      </View>

      {targets.map((target, index) => {
        const disabled = target.action.kind === "disabled";
        return (
          <Pressable
            key={`${target.control.control}:${target.control.data ?? index}`}
            accessibilityRole="button"
            accessibilityLabel={target.label}
            accessibilityState={{
              disabled,
              selected: target.selected === true,
            }}
            disabled={disabled}
            onPress={() => dispatchSafely(runtime, target.action)}
            style={[
              styles.target,
              {
                left: target.box.x,
                top: target.box.y,
                width: target.box.width,
                height: target.box.height,
              },
            ]}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000000",
    position: "relative",
    overflow: "hidden",
  },
  canvas: {
    position: "absolute",
    overflow: "hidden",
  },
  screenHost: {
    position: "absolute",
    backgroundColor: "#020508",
  },
  target: {
    position: "absolute",
    backgroundColor: "transparent",
  },
});
