/** Subsonic/OpenSubsonic envelope + XML fallback serializer. */

export const OPENSUBSONIC_VERSION = "1.16.1";
export const COMPANION_VERSION = "0.2.0";

export type SubsonicPayload = Record<string, unknown>;

export function okEnvelope(payload: SubsonicPayload = {}): Record<string, unknown> {
  return {
    status: "ok",
    version: OPENSUBSONIC_VERSION,
    type: "carozerra-companion",
    serverVersion: COMPANION_VERSION,
    openSubsonic: true,
    ...payload,
  };
}

export function failedEnvelope(
  code: number,
  message: string
): Record<string, unknown> {
  return {
    status: "failed",
    version: OPENSUBSONIC_VERSION,
    type: "carozerra-companion",
    serverVersion: COMPANION_VERSION,
    openSubsonic: true,
    error: { code, message },
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function renderElement(name: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value.map((item) => renderElement(name, item)).join("");
  }
  if (isScalar(value)) {
    return `<${name}>${escapeXml(String(value))}</${name}>`;
  }
  if (typeof value === "object") {
    const attrs: string[] = [];
    const children: string[] = [];
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child === null || child === undefined) continue;
      if (isScalar(child)) {
        attrs.push(`${key}="${escapeXml(String(child))}"`);
      } else {
        children.push(renderElement(key, child));
      }
    }
    const attrText = attrs.length ? ` ${attrs.join(" ")}` : "";
    if (!children.length) return `<${name}${attrText}/>`;
    return `<${name}${attrText}>${children.join("")}</${name}>`;
  }
  return "";
}

export function toSubsonicXml(envelope: Record<string, unknown>): string {
  const rootAttrs: string[] = [`xmlns="http://subsonic.org/restapi"`];
  const children: string[] = [];
  for (const [key, value] of Object.entries(envelope)) {
    if (value === null || value === undefined) continue;
    if (
      (key === "status" ||
        key === "version" ||
        key === "type" ||
        key === "serverVersion" ||
        key === "openSubsonic") &&
      isScalar(value)
    ) {
      rootAttrs.push(`${key}="${escapeXml(String(value))}"`);
    } else {
      children.push(renderElement(key, value));
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?><subsonic-response ${rootAttrs.join(" ")}>${children.join("")}</subsonic-response>`;
}
