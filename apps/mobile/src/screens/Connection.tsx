import { useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import {
  useMobileRuntimeState,
  type MobileRuntime,
} from "../playback/bootstrap";
import { STREAM_BITRATES, type ServerFormInput } from "../server/profile";
import {
  DEFAULT_BUILT_IN_SKIN,
  STOCK_SKINS,
  createStockSkinAsset,
  deleteImportedSkinPack,
  getSkinChoiceForAsset,
  importSkinPackFromUrl,
  loadImportedSkin,
  pickLkdClip,
  pickSkinImage,
  pickSkinPackZip,
  saveSkinChoice,
  selectBuiltInSkin,
  selectPackClip,
  type BuiltInSkinId,
  type SkinAsset,
} from "../skins/import";

export interface ConnectionScreenProps {
  readonly runtime: MobileRuntime;
  readonly skin: SkinAsset | null;
  readonly onSkinChanged: (skin: SkinAsset | null) => void;
}

type AuthMode = "password" | "apiKey";

export function ConnectionScreen(props: ConnectionScreenProps) {
  const { runtime, skin, onSkinChanged } = props;
  const state = useMobileRuntimeState(runtime);
  const [url, setUrl] = useState("");
  const [localURL, setLocalURL] = useState("");
  const [authMode, setAuthMode] = useState<AuthMode>("password");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [bitrate, setBitrate] = useState<(typeof STREAM_BITRATES)[number]>("original");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [skinPackUrl, setSkinPackUrl] = useState("");
  const [skinBusy, setSkinBusy] = useState(false);
  const [skinFeedback, setSkinFeedback] = useState<string | null>(null);

  const formInput = (): ServerFormInput => ({
    url: url.trim(),
    localURL: localURL.trim() || null,
    authKind: authMode,
    username: authMode === "password" ? username.trim() : null,
    password: authMode === "password" ? password : null,
    apiKey: authMode === "apiKey" ? apiKey.trim() : null,
    bitrate,
  });

  const handleTest = async () => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await runtime.testConnection(formInput());
      setFeedback(result.message);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async () => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const profile = await runtime.connect(formInput());
      setPassword("");
      setApiKey("");
      setFeedback(`Connected to ${profile.pointer.url}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      await runtime.disconnect();
      setFeedback("Disconnected. Local files remain available.");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportImage = async () => {
    if (skinBusy) return;
    setSkinFeedback(null);
    try {
      const picked = await pickSkinImage();
      if (!picked) return;
      onSkinChanged(picked);
      setSkinFeedback(`Imported faceplate skin: ${picked.name}`);
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportClip = async () => {
    if (skinBusy) return;
    setSkinFeedback(null);
    try {
      const picked = await pickLkdClip();
      if (!picked) return;
      onSkinChanged(picked);
      setSkinFeedback(`Imported display clip: ${picked.name}`);
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const describePack = (pack: Extract<SkinAsset, { kind: "pack" }>): string => {
    const parts: string[] = [];
    if (pack.imageUri) parts.push("faceplate");
    if (pack.clips.length > 0) {
      parts.push(`${pack.clips.length} clip${pack.clips.length === 1 ? "" : "s"}`);
    }
    return parts.join(" + ") || "pack";
  };

  const handleImportSkinPackZip = async () => {
    if (skinBusy) return;
    setSkinBusy(true);
    setSkinFeedback(null);
    try {
      const imported = await pickSkinPackZip();
      if (!imported) return;
      onSkinChanged(imported);
      setSkinFeedback(
        `Imported skin pack "${imported.name}" (${describePack(imported)}).`
      );
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSkinBusy(false);
    }
  };

  const handleImportSkinPackUrl = async () => {
    if (skinBusy) return;
    setSkinBusy(true);
    setSkinFeedback(null);
    try {
      const imported = await importSkinPackFromUrl(skinPackUrl);
      onSkinChanged(imported);
      setSkinPackUrl("");
      setSkinFeedback(
        `Imported skin pack "${imported.name}" (${describePack(imported)}).`
      );
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSkinBusy(false);
    }
  };

  const handleSelectPackClip = async (index: number) => {
    if (skinBusy || skin?.kind !== "pack") return;
    try {
      const updated = await selectPackClip(skin, index);
      onSkinChanged(updated);
      const active = updated.clips[updated.activeClipIndex];
      if (active) {
        setSkinFeedback(`Selected pack clip: ${active.name}`);
      }
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectStockSkin = async (id: BuiltInSkinId) => {
    if (skinBusy) return;
    setSkinFeedback(null);
    try {
      const next = await selectBuiltInSkin(id);
      onSkinChanged(next);
      setSkinFeedback(`Selected built-in skin: ${next.name}`);
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSelectCustomSkin = async () => {
    if (skinBusy) return;
    setSkinFeedback(null);
    try {
      const imported = await loadImportedSkin();
      if (imported) {
        await saveSkinChoice("custom");
        onSkinChanged(imported);
        setSkinFeedback(`Using custom skin: ${imported.name}`);
        return;
      }
      setSkinBusy(true);
      const pack = await pickSkinPackZip();
      if (!pack) return;
      onSkinChanged(pack);
      setSkinFeedback(
        `Imported skin pack "${pack.name}" (${describePack(pack)}).`
      );
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSkinBusy(false);
    }
  };

  const handleDeleteImportedPack = async () => {
    if (skinBusy) return;
    setSkinBusy(true);
    setSkinFeedback(null);
    try {
      const { deleted, fallbackSkin } = await deleteImportedSkinPack();
      if (fallbackSkin) {
        onSkinChanged(fallbackSkin);
      } else if (skin && skin.kind !== "stock") {
        onSkinChanged(createStockSkinAsset(DEFAULT_BUILT_IN_SKIN));
      }
      setSkinFeedback(
        deleted
          ? "Deleted imported skin pack from device storage."
          : "No imported skin pack is stored on this device."
      );
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSkinBusy(false);
    }
  };

  const handleReloadImported = async () => {
    if (skinBusy) return;
    setSkinFeedback(null);
    try {
      const imported = await loadImportedSkin();
      if (imported) {
        await saveSkinChoice("custom");
        onSkinChanged(imported);
        setSkinFeedback(`Using imported asset: ${imported.name}`);
      } else {
        setSkinFeedback("No imported skin or pack is stored on this device.");
      }
    } catch (err) {
      setSkinFeedback(err instanceof Error ? err.message : String(err));
    }
  };

  const selectedSkinChoice = getSkinChoiceForAsset(skin);

  const connectionTone =
    state.connection === "connected"
      ? styles.okBorder
      : state.connection === "error"
        ? styles.errorBorder
        : styles.neutralBorder;

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={styles.heading}>Connection</Text>
      <View style={[styles.statusCard, connectionTone]}>
        <Text style={styles.statusTitle}>
          {state.connection === "connected"
            ? `Connected: ${state.serverLabel ?? "server"}`
            : state.connection === "connecting"
              ? "Connecting…"
              : state.connection === "error"
                ? "Connection problem"
                : "Local files only"}
        </Text>
        <Text style={styles.statusBody}>
          {state.message ??
            "Connect to your own OpenSubsonic server, or keep using local files."}
        </Text>
        <Text style={styles.capability}>
          {state.canSaveDownloads
            ? "Saved offline downloads are available on this device."
            : "Saved offline downloads are disabled here; streaming and local files still work."}
        </Text>
        {state.serverId ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Disconnect server"
            disabled={busy}
            onPress={() => void handleDisconnect()}
            style={[styles.secondaryButton, busy && styles.disabled]}
          >
            <Text style={styles.secondaryButtonText}>Disconnect</Text>
          </Pressable>
        ) : null}
      </View>

      <Text style={styles.sectionTitle}>Server</Text>
      <Text style={styles.label}>Primary HTTPS URL</Text>
      <TextInput
        accessibilityLabel="Primary server URL"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        placeholder="https://music.example.com"
        placeholderTextColor="#667d8f"
        value={url}
        onChangeText={setUrl}
        style={styles.input}
      />
      <Text style={styles.hint}>
        Reverse-proxy path prefixes are preserved. Public hosts require HTTPS.
      </Text>

      <Text style={styles.label}>Trusted LAN URL (optional)</Text>
      <TextInput
        accessibilityLabel="LAN server URL"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        placeholder="http://192.168.1.20:4533"
        placeholderTextColor="#667d8f"
        value={localURL}
        onChangeText={setLocalURL}
        style={styles.input}
      />
      <Text style={styles.hint}>
        Plain HTTP is accepted only for loopback or private LAN addresses. It is tried only when the primary URL is unreachable.
      </Text>

      <Text style={styles.label}>Authentication</Text>
      <View style={styles.chipRow}>
        {(["password", "apiKey"] as const).map((mode) => (
          <Pressable
            key={mode}
            accessibilityRole="button"
            accessibilityLabel={
              mode === "password"
                ? "Use username and password"
                : "Use OpenSubsonic API key"
            }
            accessibilityState={{ selected: authMode === mode }}
            onPress={() => setAuthMode(mode)}
            style={[styles.chip, authMode === mode && styles.chipActive]}
          >
            <Text style={[styles.chipText, authMode === mode && styles.chipTextActive]}>
              {mode === "password" ? "Password" : "API key"}
            </Text>
          </Pressable>
        ))}
      </View>

      {authMode === "password" ? (
        <>
          <Text style={styles.label}>Username</Text>
          <TextInput
            accessibilityLabel="Username"
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="username"
            value={username}
            onChangeText={setUsername}
            style={styles.input}
          />
          <Text style={styles.label}>Password</Text>
          <TextInput
            accessibilityLabel="Password"
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            textContentType="password"
            value={password}
            onChangeText={setPassword}
            style={styles.input}
          />
        </>
      ) : (
        <>
          <Text style={styles.label}>API key</Text>
          <TextInput
            accessibilityLabel="API key"
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            value={apiKey}
            onChangeText={setApiKey}
            style={styles.input}
          />
        </>
      )}

      <Text style={styles.label}>Streaming bitrate</Text>
      <View style={styles.chipRow}>
        {STREAM_BITRATES.map((value) => (
          <Pressable
            key={String(value)}
            accessibilityRole="button"
            accessibilityLabel={
              value === "original" ? "Original quality" : `${value} kbps`
            }
            accessibilityState={{ selected: bitrate === value }}
            onPress={() => setBitrate(value)}
            style={[styles.chip, bitrate === value && styles.chipActive]}
          >
            <Text style={[styles.chipText, bitrate === value && styles.chipTextActive]}>
              {value === "original" ? "Original" : String(value)}
            </Text>
          </Pressable>
        ))}
      </View>

      <View style={styles.actionRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Test connection"
          disabled={busy}
          onPress={() => void handleTest()}
          style={[styles.secondaryButton, busy && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Test</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Connect to server"
          disabled={busy}
          onPress={() => void handleConnect()}
          style={[styles.primaryButton, busy && styles.disabled]}
        >
          <Text style={styles.primaryButtonText}>
            {busy ? "Working…" : "Connect"}
          </Text>
        </Pressable>
      </View>
      {feedback ? <Text style={styles.feedback}>{feedback}</Text> : null}
      <Text style={styles.hint}>
        Credentials are stored in the device secure store and are never written into the library or download queue. Legacy password encoding is disabled in this form.
      </Text>

      <Text style={styles.sectionTitle}>Faceplate skin & display clip</Text>
      <Text style={styles.label}>Faceplate skin</Text>
      <View style={styles.chipRow}>
        {STOCK_SKINS.map((option) => (
          <Pressable
            key={option.id}
            accessibilityRole="button"
            accessibilityLabel={option.label}
            accessibilityState={{ selected: selectedSkinChoice === option.id }}
            onPress={() => void handleSelectStockSkin(option.id)}
            style={[
              styles.chip,
              selectedSkinChoice === option.id && styles.chipActive,
            ]}
          >
            <Text
              style={[
                styles.chipText,
                selectedSkinChoice === option.id && styles.chipTextActive,
              ]}
            >
              {option.label}
            </Text>
          </Pressable>
        ))}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Custom Imported Skin"
          accessibilityState={{ selected: selectedSkinChoice === "custom" }}
          onPress={() => void handleSelectCustomSkin()}
          style={[
            styles.chip,
            selectedSkinChoice === "custom" && styles.chipActive,
          ]}
        >
          <Text
            style={[
              styles.chipText,
              selectedSkinChoice === "custom" && styles.chipTextActive,
            ]}
          >
            Custom Imported Skin
          </Text>
        </Pressable>
      </View>
      <Text style={styles.hint}>
        Current:{" "}
        {skin
          ? skin.kind === "stock"
            ? `${skin.name} (built-in${skin.id === "svg" ? " vector" : " skin"})`
            : skin.kind === "pack"
              ? `${skin.name} (${describePack(skin)})`
              : `${skin.name} (${skin.kind === "lkd" ? "animated clip" : "custom image"})`
          : "Minimal Vector (SVG)"}.
        {" "}SVG and executable content are rejected for custom imports; files are validated as data before use.
      </Text>
      {skin?.kind === "pack" && skin.clips.length > 1 ? (
        <>
          <Text style={styles.label}>Active pack clip</Text>
          <View style={styles.chipRow}>
            {skin.clips.map((entry, idx) => (
              <Pressable
                key={`${entry.fileName}:${idx}`}
                accessibilityRole="button"
                accessibilityLabel={`Select clip ${entry.name}`}
                accessibilityState={{ selected: idx === skin.activeClipIndex }}
                onPress={() => void handleSelectPackClip(idx)}
                style={[
                  styles.chip,
                  idx === skin.activeClipIndex && styles.chipActive,
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    idx === skin.activeClipIndex && styles.chipTextActive,
                  ]}
                >
                  {entry.name}
                </Text>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}

      <Text style={styles.label}>Import Skin Pack from URL</Text>
      <TextInput
        accessibilityLabel="Skin pack HTTPS URL"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        placeholder="https://example.com/skin-pack.zip"
        placeholderTextColor="#667d8f"
        value={skinPackUrl}
        onChangeText={setSkinPackUrl}
        style={styles.input}
      />
      <Text style={styles.hint}>
        HTTPS only (25 MiB max). Packs can include a PNG/JPEG/WebP faceplate, .lkd clips, and an optional manifest.json.
      </Text>

      <View style={styles.actionRowWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Import Skin Pack (.zip)"
          disabled={skinBusy}
          onPress={() => void handleImportSkinPackZip()}
          style={[styles.primaryButton, skinBusy && styles.disabled]}
        >
          <Text style={styles.primaryButtonText}>
            {skinBusy ? "Importing…" : "Import Skin Pack (.zip)"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Import Skin Pack from URL"
          disabled={skinBusy}
          onPress={() => void handleImportSkinPackUrl()}
          style={[styles.secondaryButton, skinBusy && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Import Skin Pack from URL</Text>
        </Pressable>
      </View>

      <View style={styles.actionRowWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Import faceplate image"
          disabled={skinBusy}
          onPress={() => void handleImportImage()}
          style={[styles.secondaryButton, skinBusy && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Import image</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Import display clip"
          disabled={skinBusy}
          onPress={() => void handleImportClip()}
          style={[styles.secondaryButton, skinBusy && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Import clip</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reload imported skin"
          disabled={skinBusy}
          onPress={() => void handleReloadImported()}
          style={[styles.secondaryButton, skinBusy && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Reload</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Delete Imported Pack"
          disabled={skinBusy}
          onPress={() => void handleDeleteImportedPack()}
          style={[styles.secondaryButton, skinBusy && styles.disabled]}
        >
          <Text style={styles.secondaryButtonText}>Delete Imported Pack</Text>
        </Pressable>
      </View>
      {skinFeedback ? <Text style={styles.feedback}>{skinFeedback}</Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#0a0f15",
  },
  content: {
    padding: 16,
    paddingBottom: 30,
  },
  heading: {
    color: "#eefbff",
    fontSize: 22,
    fontWeight: "800",
    marginBottom: 12,
  },
  statusCard: {
    backgroundColor: "#111923",
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    marginBottom: 18,
  },
  neutralBorder: { borderColor: "#2a3a49" },
  okBorder: { borderColor: "#1f849d" },
  errorBorder: { borderColor: "#9b4a4a" },
  statusTitle: {
    color: "#e5f8ff",
    fontSize: 15,
    fontWeight: "700",
  },
  statusBody: {
    color: "#9db6c7",
    fontSize: 12,
    lineHeight: 18,
    marginTop: 5,
  },
  capability: {
    color: "#78d8ea",
    fontSize: 11,
    marginTop: 8,
  },
  sectionTitle: {
    color: "#8bdff2",
    fontSize: 13,
    fontWeight: "800",
    letterSpacing: 0.6,
    textTransform: "uppercase",
    marginTop: 8,
    marginBottom: 8,
  },
  label: {
    color: "#c8dbe6",
    fontSize: 12,
    fontWeight: "700",
    marginTop: 10,
    marginBottom: 5,
  },
  input: {
    backgroundColor: "#111923",
    borderColor: "#2b3b4b",
    borderWidth: 1,
    borderRadius: 9,
    color: "#eefbff",
    fontSize: 14,
    paddingHorizontal: 11,
    paddingVertical: 9,
  },
  hint: {
    color: "#7890a1",
    fontSize: 11,
    lineHeight: 16,
    marginTop: 5,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 7,
  },
  chip: {
    borderWidth: 1,
    borderColor: "#2e4050",
    borderRadius: 16,
    paddingHorizontal: 11,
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
  actionRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 16,
  },
  actionRowWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 12,
  },
  primaryButton: {
    backgroundColor: "#0f6b82",
    borderColor: "#2bc7e4",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  primaryButtonText: {
    color: "#e9fcff",
    fontWeight: "800",
    fontSize: 13,
  },
  secondaryButton: {
    backgroundColor: "#17222e",
    borderColor: "#314555",
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
  },
  secondaryButtonText: {
    color: "#bfe8f2",
    fontWeight: "700",
    fontSize: 12,
  },
  disabled: {
    opacity: 0.45,
  },
  feedback: {
    color: "#8de6f5",
    fontSize: 12,
    marginTop: 10,
    lineHeight: 17,
  },
});
