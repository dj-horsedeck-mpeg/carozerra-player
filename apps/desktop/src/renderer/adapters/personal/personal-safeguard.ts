import type { KeyValueStore, SourceId } from "@carozerra/core";
import type { CarozerraDesktopBridge } from "../../../preload/preload.js";

export const SPW_OPT_IN_KEY = "personal:spwExperimentalEnabled";

export async function initPersonalSafeguard(
  bridge: CarozerraDesktopBridge,
  store: KeyValueStore
): Promise<void> {
  const saved = await bridge.kvGet(SPW_OPT_IN_KEY).catch(() => null);
  if (saved != null) store.set(SPW_OPT_IN_KEY, Boolean(saved));
}

export function isSpwExperimentalEnabled(store: KeyValueStore): boolean {
  return Boolean(store.get<boolean>(SPW_OPT_IN_KEY));
}

export function setSpwExperimentalEnabled(
  store: KeyValueStore,
  enabled: boolean
): void {
  store.set(SPW_OPT_IN_KEY, Boolean(enabled));
}

export function isPersonalProviderTabVisible(
  sourceId: SourceId,
  store: KeyValueStore
): boolean {
  if (sourceId === "spotify-free") return isSpwExperimentalEnabled(store);
  return true;
}

/**
 * Renders the collapsed safeguard opt-in toggle for the unofficial web scraper
 * (`spw-bridge.ts`) so Paid Spotify Premium credentials are never entered by mistake.
 */
export function renderPersonalBridgeSafeguard(
  host: HTMLElement,
  store: KeyValueStore,
  onToggle: (enabled: boolean) => void
): void {
  const enabled = isSpwExperimentalEnabled(store);
  host.innerHTML = `
    <details style="font-size:11px;color:#8aa4b8;">
      <summary style="cursor:pointer;user-select:none;">Experimental Bridge — Throwaway Free Account Only (${enabled ? "Enabled" : "Locked"})</summary>
      <div style="display:flex;align-items:center;gap:8px;margin-top:6px;padding:6px 8px;background:#101720;border:1px solid #354759;border-radius:6px;flex-wrap:wrap;">
        <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
          <input type="checkbox" id="chk-spw-experimental" ${enabled ? "checked" : ""} />
          <span>Experimental Bridge — Throwaway Free Account Only</span>
        </label>
        <span style="color:#d49d6a;">Never sign in here with your paid Spotify Premium account; use Spotify (Premium) PKCE above.</span>
      </div>
    </details>
  `;
  const chk = host.querySelector("#chk-spw-experimental") as HTMLInputElement | null;
  if (chk) {
    chk.onchange = () => {
      setSpwExperimentalEnabled(store, chk.checked);
      renderPersonalBridgeSafeguard(host, store, onToggle);
      onToggle(chk.checked);
    };
  }
}
