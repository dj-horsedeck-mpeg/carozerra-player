import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import type { MobileRuntime } from "../playback/bootstrap";
import type { SkinAsset } from "../skins/import";
import { AlbumsScreen } from "./Albums";
import { ConnectionScreen } from "./Connection";
import { DownloadsScreen } from "./Downloads";
import { LocalScreen } from "./Local";
import { NowPlayingBar } from "./NowPlayingBar";
import { PlaylistsScreen } from "./Playlists";
import { SearchScreen } from "./Search";

export type PortraitTab =
  | "connection"
  | "playlists"
  | "albums"
  | "search"
  | "local"
  | "downloads";

export interface PortraitScreenProps {
  readonly runtime: MobileRuntime;
  readonly skin: SkinAsset | null;
  readonly onSkinChanged: (skin: SkinAsset | null) => void;
  readonly activeTab: PortraitTab;
  readonly onTabChange: (tab: PortraitTab) => void;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly topInset: number;
  readonly bottomInset: number;
}

const TABS: ReadonlyArray<readonly [PortraitTab, string]> = [
  ["connection", "Settings"],
  ["playlists", "Playlists"],
  ["albums", "Albums"],
  ["search", "Search"],
  ["local", "Local"],
  ["downloads", "Downloads"],
];

export function PortraitScreen(props: PortraitScreenProps) {
  const {
    runtime,
    skin,
    onSkinChanged,
    activeTab,
    onTabChange,
    searchQuery,
    onSearchQueryChange,
    topInset,
    bottomInset,
  } = props;

  return (
    <View style={[styles.root, { paddingTop: topInset }]}>
      <View style={styles.menuBar}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.menuContent}
        >
          {TABS.map(([tab, label]) => {
            const active = tab === activeTab;
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected: active }}
                onPress={() => onTabChange(tab)}
                style={[styles.menuItem, active && styles.menuItemActive]}
              >
                <Text style={[styles.menuText, active && styles.menuTextActive]}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
      <View style={styles.content}>
        {activeTab === "connection" ? (
          <ConnectionScreen
            runtime={runtime}
            skin={skin}
            onSkinChanged={onSkinChanged}
          />
        ) : activeTab === "playlists" ? (
          <PlaylistsScreen runtime={runtime} />
        ) : activeTab === "albums" ? (
          <AlbumsScreen runtime={runtime} />
        ) : activeTab === "search" ? (
          <SearchScreen
            runtime={runtime}
            query={searchQuery}
            onQueryChange={onSearchQueryChange}
          />
        ) : activeTab === "local" ? (
          <LocalScreen runtime={runtime} />
        ) : (
          <DownloadsScreen runtime={runtime} />
        )}
      </View>
      <NowPlayingBar runtime={runtime} bottomInset={bottomInset} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#080d12",
  },
  menuBar: {
    backgroundColor: "#0c131b",
    borderBottomColor: "#233140",
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 7,
  },
  menuContent: {
    paddingHorizontal: 10,
    gap: 6,
  },
  menuItem: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: "#243545",
    backgroundColor: "#111b25",
  },
  menuItemActive: {
    backgroundColor: "#0d4d5f",
    borderColor: "#3dd8f2",
  },
  menuText: {
    color: "#9bb3c3",
    fontSize: 12,
    fontWeight: "700",
  },
  menuTextActive: {
    color: "#e2fcff",
  },
  content: {
    flex: 1,
  },
});
