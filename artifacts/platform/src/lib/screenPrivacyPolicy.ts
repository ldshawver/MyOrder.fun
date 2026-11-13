export type ScreenPrivacyMode = "off" | "sensitive" | "all";

const SENSITIVE_PATHS = [
  /^\/dashboard(?:\/|$)/,
  /^\/cart(?:\/|$)/,
  /^\/checkout(?:\/|$)/,
  /^\/orders(?:\/|$)/,
  /^\/staff(?:\/|$)/,
  /^\/notifications(?:\/|$)/,
  /^\/account(?:\/|$)/,
  /^\/profile(?:\/|$)/,
  /^\/credits(?:\/|$)/,
  /^\/csr-settings(?:\/|$)/,
  /^\/admin(?:\/|$)/,
  /^\/global-admin(?:\/|$)/,
];

export function isSensitiveScreenPath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0] || "/";
  return SENSITIVE_PATHS.some(pattern => pattern.test(pathname));
}

export function shouldProtectScreen(mode: ScreenPrivacyMode, path: string): boolean {
  return mode === "all" || (mode === "sensitive" && isSensitiveScreenPath(path));
}
