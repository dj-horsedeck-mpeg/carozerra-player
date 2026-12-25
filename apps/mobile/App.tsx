import { useEffect, useState } from "react";
import {
  AppState,
  StatusBar,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from "react-native-safe-area-context";

import { Dashboard } from "./src/dashboard/Dashboard";
import { selectLayoutMode } from "./src/dashboard/controller";
import {
  getMobileRuntime,
  type MobileRuntime,
} from "./src/playback/bootstrap";
import { PortraitScreen, type PortraitTab } from "./src/screens/Portrait";
import {
  loadBundledSkins,
  loadImportedSkin,
  type SkinAsset,
} from "./src/skins/import";

function AppShell() {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [runtime] = useState<MobileRuntime>(() => getMobileRuntime());
  const [skin, setSkin] = useState<SkinAsset | null>(null);
  const [activeTab, setActiveTab] = useState<PortraitTab>("playlists");
  const [searchQuery, setSearchQuery] = useState("");
  const [appState, setAppState] = useState(AppState.currentState);

  useEffect(() => {
    void runtime.init().catch(() => {});
  }, [runtime]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      setAppState(next);
      if (next === "active") runtime.handleAppActive();
      else if (next === "background") runtime.handleAppBackground();
    });
    return () => {
      subscription.remove();
    };
  }, [runtime]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const imported = await loadImportedSkin().catch(() => null);
      if (cancelled) return;
      if (imported) {
        setSkin(imported);
        return;
      }
      const bundled = await loadBundledSkins().catch(() => []);
      if (cancelled) return;
      setSkin(bundled[0] ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const mode = selectLayoutMode(width, height);
  const foreground = appState === "active";
  const safeWidth = Math.max(1, width - insets.left - insets.right);
  const safeHeight = Math.max(1, height - insets.top - insets.bottom);

  return (
    <View style={styles.root}>
      <StatusBar hidden={mode === "dashboard"} barStyle="light-content" />
      {mode === "dashboard" && (
        <View
          style={[
            styles.dashboardHost,
            {
              paddingTop: insets.top,
              paddingBottom: insets.bottom,
              paddingLeft: insets.left,
              paddingRight: insets.right,
            },
          ]}
        >
          <Dashboard
            runtime={runtime}
            skin={skin}
            width={safeWidth}
            height={safeHeight}
            foreground={foreground}
          />
        </View>
      )}
      <View style={mode === "dashboard" ? { display: "none" } : { flex: 1 }}>
        <PortraitScreen
          runtime={runtime}
          skin={skin}
          onSkinChanged={setSkin}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          topInset={insets.top}
          bottomInset={insets.bottom}
        />
      </View>
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppShell />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000000",
  },
  dashboardHost: {
    flex: 1,
    backgroundColor: "#000000",
    alignItems: "center",
    justifyContent: "center",
  },
});
