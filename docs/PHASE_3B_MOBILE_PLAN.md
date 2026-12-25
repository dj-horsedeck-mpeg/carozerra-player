# Phase 3B — mobile implementation plan

**Target:** one iOS/Android phone app, Expo SDK 55 New Architecture. This brief supersedes the Phase 3B Nitro Player, Skia and commercial provider choices. Use `expo-audio`, SVG, BYOS OpenSubsonic and user-selected device files. Defer full MediaStore/MPMediaLibrary enumeration, car integrations and submission to later work. No changes to desktop or companion. All commands and edits below are future implementation steps.

## M1 — workspace, build boundaries and native configuration

Use Node 22 LTS (22.13+), the workspace's pnpm version and isolated linker. Add only `- "apps/mobile"` under `packages:` in `pnpm-workspace.yaml`; preserve `allowBuilds`. No root dependency overrides, hoisting, additional lockfile or React aliases. Create private `@carozerra/mobile@0.2.0`, **CommonJS package scope** (omit `type`), `main: index.ts`; `registerRootComponent(App)` from `expo`. Extend `expo/tsconfig.base` with `strict`, `noEmit`, `moduleResolution: "bundler"`, `jsx: "react-jsx"`; include app, config, tests and module TS, exclude native output. Use root ESLint flat config. Scripts: `start: expo start`, `typecheck: tsc -p tsconfig.json --noEmit`, `lint: eslint index.ts App.tsx app.config.ts src tests modules`, `test: vitest run`, `test:android: expo export --platform android --clear`. Vitest uses Node, explicit imports, fake ports and no native module initialization.

Exact `apps/mobile/package.json` pins ([SDK matrix](https://unpkg.com/expo@55.0.27/bundledNativeModules.json), [preset](https://unpkg.com/expo@55.0.27/package.json)):

```json
{
  "dependencies": {
    "@carozerra/core": "workspace:*",
    "@carozerra/faceplate": "workspace:*",
    "@react-native-async-storage/async-storage": "2.2.0",
    "expo": "55.0.27",
    "expo-asset": "55.0.17",
    "expo-audio": "55.0.15",
    "expo-crypto": "55.0.16",
    "expo-dev-client": "55.0.36",
    "expo-document-picker": "55.0.14",
    "expo-file-system": "55.0.23",
    "expo-keep-awake": "55.0.8",
    "expo-modules-core": "55.0.25",
    "expo-secure-store": "55.0.15",
    "react": "19.2.0",
    "react-native": "0.83.6",
    "react-native-safe-area-context": "5.6.2",
    "react-native-svg": "15.15.3"
  },
  "devDependencies": {
    "@babel/core": "7.28.6",
    "@types/node": "22.15.30",
    "@types/react": "19.2.2",
    "babel-preset-expo": "55.0.23",
    "typescript": "5.9.3",
    "vitest": "3.2.4"
  }
}
```

### Shared entry points and Metro

Inspection result: **zero direct Node-only imports in either inspected `src/index.ts`**. Both packages export TS source with relative `.js` re-exports. Core's root also exposes unrelated providers; faceplate's root exposes a web widget. Transitive imports and actual bundles remain unverified. Do not rely on tree shaking.

Add `"./mobile": { "types": "./src/mobile.ts", "default": "./src/mobile.ts" }` to each package's `exports`, retaining all existing keys. In core's `src/mobile.ts` export only needed symbols from `providers/{types,local-music-provider,subsonic-provider}`, `queue/queue-engine` and `faceplate/geometry`; in faceplate's export `lkd/decoder`, `oel/pixel-font` and a brand-free static bezel factory. Use explicit relative `.js` imports. Inspect implementations **during M1** for actual signatures, DOM use and cross-imports. Extract pure SVG geometry into `packages/faceplate/src/svg/mobile-bezel.ts` if the original includes branding or browser logic; never bundle the branded string and strip it at runtime. Keep Canvas, web widget, clip catalog, Node adapters and `core/personal` unreachable. Use pure relative imports internally, `@carozerra/core/mobile` from faceplate and `@carozerra/{core,faceplate}/mobile` from the app. Resolve `fflate` via its browser export. Inject runtime dependencies; no Node shims.

`apps/mobile/metro.config.js` (preserve Expo defaults, pnpm hierarchical lookup and real symlink targets; explicit watch roots avoid unrelated trees):

```js
const { getDefaultConfig } = require('expo/metro-config');
const path = require('node:path');
const fs = require('node:fs');
const { isBuiltin } = require('node:module');
const app = __dirname;
const root = path.resolve(app, '../..');
const shared = ['core', 'faceplate'].map(p => path.join(root, 'packages', p));
const config = getDefaultConfig(app);
config.watchFolders = [...shared, path.join(root, 'node_modules')];
const r = config.resolver;
r.nodeModulesPaths = [path.join(app, 'node_modules'), path.join(root, 'node_modules')];
r.unstable_enablePackageExports = true;
r.assetExts = [...new Set([...r.assetExts, 'lkd'])];
const base = r.resolveRequest;
const personal = process.env.BUILD_FLAVOR === 'personal';
r.resolveRequest = (ctx, name, platform) => {
  if (isBuiltin(name) || name.startsWith('node:') || name === '@carozerra/core/personal')
    throw new Error(`Forbidden mobile dependency: ${name}`);
  if (name === 'mobile-skin-assets')
    name = path.join(app, personal ? 'local-assets/index.ts' : 'src/skins/empty.ts');
  if (shared.some(dir => ctx.originModulePath.startsWith(dir + path.sep)) &&
      name.startsWith('.') && name.endsWith('.js')) {
    const file = path.resolve(path.dirname(ctx.originModulePath), name);
    if (!fs.existsSync(file) && fs.existsSync(file.slice(0, -3) + '.ts'))
      name = file.slice(0, -3) + '.ts';
  }
  return (base ?? ctx.resolveRequest)(ctx, name, platform);
};
module.exports = config;
```

`apps/mobile/babel.config.js`:

```js
module.exports = function (api) {
  api.cache(true);
  return { presets: ['babel-preset-expo'] };
};
```

Node imports above run only in Metro's host process. Keep Expo's default Babel transforms; no Babel paths or workspace-wide changes. Run root `pnpm install` once after manifests, review `pnpm-lock.yaml` for unrelated churn. From `apps/mobile` run `pnpm exec expo install --check`, `pnpm why react react-native`, then both exports below. Check one React/RN runtime per app; smoke-import both subpaths on Hermes. If the SDK matrix changes, update pins together after review.

### Flavor policy

`app.config.ts`: default-export a pure config function reading `process.env.BUILD_FLAVOR ?? 'store'`; throw for other values besides `store`/`personal`, and for personal with `EAS_BUILD` or `EAS_BUILD_PROFILE`. Use `name: 'Carozerra'`, `slug: 'carozerra-mobile'`, `orientation: 'default'`, `ios.bundleIdentifier` and `android.package` = `com.carozerra.player` (reserve before distribution; append `.personal` locally), `ios.infoPlist.NSLocalNetworkUsageDescription` explaining LAN music server access, `extra: { buildFlavor }`. No credentials. SDK 55 requires New Architecture. Plugins:

```ts
plugins: [
  'expo-secure-store',
  ['expo-audio', {
    enableBackgroundPlayback: true, enableBackgroundRecording: false,
    microphonePermission: false, recordAudioAndroid: false
  }]
]
```

Store ships only original MIT vector art/font, synthetic visuals, local import and user-owned server access. No Pioneer marks/photos, scraping, commercial providers, bundled private clips, remote code or broad storage/recording permissions. Runtime import accepts validated local images and `.lkd` as data only. Personal uses the same providers. Add `apps/mobile/local-assets/`, `ios/`, `android/`, `.expo/`, `dist/` scoped to mobile in root `.gitignore`. Local opt-in: create ignored `local-assets/index.ts` with static `require('./skin.png')` / `require('./clip.lkd')` asset IDs, or empty array. Declare `mobile-skin-assets` as a default readonly number array in `src/skins/assets.d.ts`; store `empty.ts` exports `[]`. Never enumerate that directory for store. Restart Metro with `--clear` on flavor changes. EAS uses Git exclusions; verify archive contents before upload. Store review still requires privacy disclosures, rights, device testing and current platform submission requirements.

`apps/mobile/eas.json` (run EAS from this directory, default free queue/resources within quota; no paid workers, automatic submission or mandatory updates):

```json
{
  "build": {
    "development": { "developmentClient": true, "distribution": "internal", "env": { "BUILD_FLAVOR": "store" } },
    "preview": { "distribution": "internal", "android": { "buildType": "apk" }, "env": { "BUILD_FLAVOR": "store" } },
    "production": { "distribution": "store", "android": { "buildType": "app-bundle" }, "env": { "BUILD_FLAVOR": "store" } }
  }
}
```

## M2 — server, library and offline storage

- Connect form: primary HTTPS base URL, optional explicitly trusted LAN `localURL`, username/password or API key, bitrate `original | 96 | 128 | 192 | 256 | 320` kbps. Normalize trailing slashes, preserve reverse proxy prefixes, reject userinfo/query/fragment, require trusted TLS on both, disallow cross-origin redirects. Ping primary with 5 s timeout; try LAN once on timeout/unreachable only, never on TLS/auth errors. Require matching user-confirmed server identity before using alternate for downloads. Retry primary next session. No global cleartext exceptions.
- Persist versioned `{id, url, localURL?, authKind, bitrate}` in AsyncStorage; SecureStore key `server.<id>` holds username/password or API key. Validate ping before saving; write secret then pointer, roll back on failure; clear both on disconnect and invalidate pending jobs. Missing secret ⇒ reconnect. Inject fetch, storage and `expo-crypto` into `SubsonicProvider` as needed. Use fresh random salt per request, `u`, `t=MD5(password + salt)` hex, `s`, or `apiKey`; explicit legacy `p=enc:` only over TLS. Use `v=1.16.1`, `c=carozerra`, `f=json` for metadata. Redact requests/errors. Never persist signed URLs, salts, auth headers or cookies. Set `maxBitRate` unless original; request MP3 for iOS-incompatible formats.
- Adapt provider results to unified playlists/tracks; expose album sections as unified collections. Page playlists/albums, debounce search and ignore stale results. Use DocumentPicker `audio/*`, copy to app-owned storage, record stable IDs and relative paths; play through the local provider. Screens consume unified models and capabilities only.
- Offline queue: persist `{serverId, trackId, quality, state, bytes, relativePath}`; one foreground worker, queued/downloading/ready/failed, cancel/retry/delete. Resolve live request credentials immediately before transfer via `expo-file-system` (legacy resumable API for progress; never persist resume blobs). Download to opaque `.part`, verify status, expected bytes where available, audio identity/integrity before atomic rename; no tag edits. Requeue interrupted jobs on launch. Lookahead goes to `Paths.cache/audio-cache`; explicit saves to `Paths.document/saved-library`, partition by server. Prefer verified saved file, then cache, then live source. Purge private cache on logout.
- Before writing saved audio on iOS, call an Apple-only local Expo module registered under `modules/backup-exclusion` via Expo autolinking. Swift sets and reads back `URLResourceValues.isExcludedFromBackup = true` on the app-owned directory; fail closed if unavailable. Load via `requireOptionalNativeModule` on iOS only. No Android data-sync foreground service. Background download continuation is outside M2.

## M3 — single playback owner and future car boundary

Define this framework-free port in `src/playback/controller.ts`. Use stable occurrence IDs for duplicate tracks. `PlaybackSnapshot` contains revision, ordered entries `{id, track: UnifiedTrack}`, current ID, playing/buffering, position and duration in seconds, shuffle, available actions and sanitized error. `BrowseItem` contains stable ID, title, subtitle, playable flag and optional local artwork. No credentials or platform objects cross the boundary.

```ts
type Command =
  | { type: 'play' | 'pause' | 'next' | 'previous' | 'stop' }
  | { type: 'seek'; seconds: number }
  | { type: 'shuffle'; enabled: boolean }
  | { type: 'select'; id: string }
  | { type: 'queue'; tracks: readonly UnifiedTrack[]; start: number };
interface MobilePlaybackController {
  getSnapshot(): Readonly<PlaybackSnapshot>;
  subscribe(listener: () => void): () => void;
  dispatch(command: Command): Promise<void>;
  browse(parentId: string, offset: number, limit: number): Promise<readonly BrowseItem[]>;
  search(query: string): Promise<readonly BrowseItem[]>;
  dispose(): Promise<void>;
}
```

1. Bootstrap once outside React. Inject `QueueEngine`, source resolver, catalog, random function and audio port. Bind React with `useSyncExternalStore`; cache snapshots until revision changes. Serialize commands, reject stale source completions via generation ID. Persist only IDs/order, RDM, cursor and position for resumption. Restore paused. Rotation never recreates the player.
2. **SDK 55 constraint:** [`useAudioPlaylist`](https://unpkg.com/expo-audio@55.0.15/build/ExpoAudio.d.ts) owns an `AudioPlaylist` for a component lifetime, automatically releases on unmount and exposes status via `useAudioPlaylistStatus`. [Only `AudioPlayer` exposes lock-screen methods](https://unpkg.com/expo-audio@55.0.15/build/AudioModule.types.d.ts). Do not mount a second player or sync two playlists. Use one `createAudioPlayer(null, { updateInterval: 500 })` in the headless adapter. Await `setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: true, interruptionMode: 'doNotMix' })`. Subscribe once to `playbackStatusUpdate`.
3. QueueEngine owns order and cursor. On play, resolve live `{uri, headers}`, `replace`, activate `setActiveForLockScreen(true, metadata)` on the sole player before playback, then `play()`. Supply title, artist, albumTitle and safe local artwork; `updateLockScreenMetadata` on changes, including delayed art for the current ID only. Keep session active across pause/resume. Observe native play/pause/seek status without echoing commands. Android needs active lock-screen controls and media playback foreground service to avoid the roughly three-minute background cutoff. Stop clears controls and lookahead; dispose removes subscriptions and calls `player.remove()`.
4. Feed progress to QueueEngine; at ≤20 s remaining, warm the next adapter once and `preload` its resolved source. Clear stale preload on seek/order/server changes. On `didJustFinish`, advance once per loaded generation, replace in place or stop at end. Ignore old finish events until new load is confirmed. RDM toggles engine shuffle; if absent, add a pure queue-order helper at the mobile adapter boundary: seeded-testable Fisher–Yates on remaining occurrence IDs, retain history/current, restore original unplayed order on off. Never shuffle in native playback as well.
5. Locked-device gate: test **over five minutes and across two boundaries** on each platform, interruptions, pause/resume, seek, art refresh, unplug, rotation and reconnect. JS callbacks can stall under suspension; Expo's player does not guarantee remote next/previous or native queue advancement. If transitions fail, block release and implement native queue/session handling behind the audio port. Do not use background timers or claim Expo Go proves this works.

**Phase 4 only:** `plugins/with-car-audio.js` adds CarPlay scene/entitlement after approval and Android `MediaBrowserService` + `automotive_app_desc.xml`. Bridge serialized commands, browse pages and revisioned snapshots to one native session, with native cold-start/resumption storage when JS is absent. `CPTemplateApplicationSceneDelegate` uses `CarPlayHelper` with `CPTabBarTemplate` (Home, Playlists, Library, Downloaded), `CPListTemplate` (A–Z/# above 200/500 rows) and `CPNowPlayingTemplate`. Android Auto uses browse, voice search and resumption. Test simulator and DHU. **Animated `.lkd`, custom controls and ticker belong only on the phone landscape/parked UI. Never render these or lyrics on either driving surface.**

## M4 — two layouts, one session

- `useWindowDimensions()` + safe-area insets: width > height selects full-screen dashboard, otherwise portrait. Keep navigation, search and playback state above this branch. Portrait tabs: connection/settings, Playlists, Albums, Search, Local and Downloads via a compact library menu; virtualized lists, loading/empty/error states, persistent Now Playing bar with previous/play/pause/next and accessible RDM state. Allow local-only launch.
- Landscape: hide status bar, activate `expo-keep-awake` only while focused and foreground. Memoize static `SvgXml` bezel or validated imported local raster skin. Contain-fit `1559 × 503` with scale `min(w/1559,h/503)` and centered offsets. Invert offsets and scale for normalized touches; reject letterbox taps. Use all 18 Geometry hitboxes; screen left `0.3200`, RDM center `(0.746,0.807)`. Map transport and RDM to controller commands; disable unsupported actions. Provide accessible press targets without overlapping neighbors.
- Decode validated `.lkd` bytes once with faceplate decoder; enforce input, decompression and frame-count limits before allocation. Cache a bounded window of 256 × 64 cells as horizontal runs grouped into one SVG `Path` per intensity. Integer cell edges, no interpolated raster scaling. Overlay black HUD cutouts and pixel-font ticker with clipped, time-based scrolling. Use elapsed time and clip cadence capped at 15 fps, skip missed frames, pause when hidden/backgrounded, dispose on clip change. Synthetic fallback on decode failure. Profile dense clips on a low-end phone before considering Skia.
- SVG, picker, basic playback and rotation can be prototyped in a **matching SDK 55 Expo Go** where available (`pnpm exec expo start --go`). Disable saved downloads without the exclusion module. A development build is required for native config, backup exclusion and reliable lock-screen/service tests. Windows supports local Android builds; use EAS or macOS for iOS. EAS quotas and Apple signing/membership requirements are separate.

## Ordered file checklist and acceptance

Paths below are relative to `apps/mobile/` unless prefixed `root:`. Braces enumerate files. Create in listed order, editing the initial shell in M4. No generated native projects in Git.

| Step | Files in order | Vitest gate |
|---|---|---|
| M1 | `root:.gitignore`, `root:pnpm-workspace.yaml`, `root:packages/{core,faceplate}/package.json`, `root:packages/core/src/mobile.ts`, `root:packages/faceplate/src/{svg/mobile-bezel,mobile}.ts`, `package.json`, `tsconfig.json`, `metro.config.js`, `babel.config.js`, `src/skins/{assets.d,empty}.ts`, `app.config.ts`, `eas.json`, `index.ts`, `App.tsx`, `tests/flavor.test.ts`, `root:pnpm-lock.yaml` | Default store, unknown rejected, local personal allowed, EAS personal rejected, plugin permissions and all profiles; verify asset resolution in both flavors. |
| M2 | `src/server/{profile,persistence,subsonic}.ts`, `src/library/{catalog,local}.ts`, `modules/backup-exclusion/{expo-module.config.json,ios/BackupExclusion.podspec,ios/BackupExclusionModule.swift,index.ts}`, `src/offline/{queue,files}.ts`, `tests/{server-persistence,offline}.test.ts` | Fake stores/fetch: round trip both auth modes, missing secret, rollback, logout, failover limits, fresh credentials, no secrets on disk; cancel/retry, corrupt partial and backup failure. |
| M3 | `src/playback/{controller,queueAdapter,expoAudio,bootstrap}.ts`, `tests/playback-controller.test.ts` | Fake port/clock: single owner, subscribe/dispose, duplicates, RDM history, preload once, stale load/finish, lock metadata, restore and end. |
| M4 | `src/screens/{Connection,Playlists,Albums,Search,Local,Downloads,NowPlayingBar,Portrait}.tsx`, `src/skins/import.ts`, `src/dashboard/{controller,frames}.ts`, `src/dashboard/{Oel,Dashboard}.tsx`, `App.tsx`, `tests/{faceplate-controller,store-bundle}.test.ts`, `scripts/check-store.cjs` | Synthetic clips only: scaling/letterbox, RDM and transport dispatch, ticker wrap, frame bounds, malformed data, rotation cleanup; test scanner against positive and negative fixtures. |

Final gates from root (five projects; verify each reports actual tests, since some runners treat `--` as end of options):

```powershell
pnpm -r typecheck
pnpm -r lint
pnpm -r test -- --reporter=dot
```

If the separator is forwarded literally, also run `pnpm -r run test --reporter=dot` and verify counts. From `apps/mobile` on a clean generated tree:

```powershell
$env:BUILD_FLAVOR = 'store'
pnpm exec expo export --platform android --clear --source-maps --output-dir dist/android
pnpm exec expo export --platform ios --clear --source-maps --output-dir dist/ios
node scripts/check-store.cjs dist
pnpm exec expo prebuild --clean --no-install
```

Fail the scanner on missing maps, Node built-in imports in reachable shared sources (including `node:fs`, `node:crypto`, `node:sqlite`), Node `fflate` entry, web widget, personal paths, private assets, Pioneer branding, Pathfinder, `yt-dlp` or ad-pruning code. Inspect normalized map sources/content, emitted asset inventory and JS strings; never ship audit maps. Check generated iOS `UIBackgroundModes` includes audio and no mic usage; Android media playback service and foreground permissions present, no recording or `FOREGROUND_SERVICE_DATA_SYNC`. Car declarations wait for Phase 4. Require real device tests above, offline restart in airplane mode and a store archive inspection before sign-off.
