const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export type LocalTargetDecision =
  | { readonly kind: "allow"; readonly url: string }
  | {
      readonly kind: "deny";
      readonly reason: "invalid_url" | "unsupported_scheme" | "external_target_not_allowed";
    };

export function evaluateLocalTarget(rawUrl: string): LocalTargetDecision {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { kind: "deny", reason: "invalid_url" };
  }
  if (url.protocol === "file:") {
    if (url.hostname !== "" || url.pathname.startsWith("//")) {
      return { kind: "deny", reason: "external_target_not_allowed" };
    }
    return { kind: "deny", reason: "unsupported_scheme" };
  }
  if (url.protocol === "about:" && url.pathname === "blank") {
    return { kind: "allow", url: url.toString() };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "deny", reason: "unsupported_scheme" };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    return { kind: "deny", reason: "external_target_not_allowed" };
  }
  return { kind: "allow", url: url.toString() };
}

export function isLocalTarget(rawUrl: string): boolean {
  return evaluateLocalTarget(rawUrl).kind === "allow";
}

export function siteForUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "";
    }
    return url.origin.toLowerCase();
  } catch {
    return "";
  }
}

export function originForUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}
