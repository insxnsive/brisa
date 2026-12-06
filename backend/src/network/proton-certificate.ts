import type { ProtonHumanVerificationMethod } from "./proton-captcha";

export type ProtonCertificateErrorCode =
  | "CAPTCHA_REQUIRED"
  | "CAPTCHA_INVALID"
  | "CAPTCHA_CANCELLED"
  | "APP_VERSION_UNSUPPORTED"
  | "INVALID_SESSION"
  | "SESSION_PERSISTENCE"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "CONFIGURATION_ERROR"
  | "COUNTRY_UNAVAILABLE";

const SAFE_FAILURE_CODES = new Set<ProtonCertificateErrorCode>([
  "CAPTCHA_REQUIRED",
  "CAPTCHA_INVALID",
  "APP_VERSION_UNSUPPORTED",
  "INVALID_SESSION",
  "SESSION_PERSISTENCE",
  "NETWORK_ERROR",
  "TIMEOUT",
  "CONFIGURATION_ERROR",
  "COUNTRY_UNAVAILABLE",
]);

export const SESSION_EXPIRED_RE =
  /\b(?:sess(?:a|ã)o (?:proton )?(?:expirada|inv[aá]lida)|session (?:expired|invalid)|not signed in|no saved session found|saved proton session was rejected(?:\s*\((?:code \d+|http \d+)\))?|error reading password(?::\s*[^\r\n]*)?)\b/i;

export const COUNTRY_UNAVAILABLE_RE =
  /\b(?:nenhum (?:candidato|servidor)[^.]*eleg[ií]|no eligible (?:server|candidate)|no suitable servers(?: found)?(?: for countries)?|no server[^.]*available|country[^.]*(?:unavailable|not supported))\b/i;

const COUNTRY_UNAVAILABLE_MESSAGE = "No eligible server is available for this account and country. Choose another country or check the plan.";

const CONFIGURATION_ERROR_MESSAGE = "The WireGuard profile could not be generated. Try another route.";

export const APP_VERSION_UNSUPPORTED_RE =
  /\b(?:authentication failed with code: 50(?:01|03|05)|proton no longer accepts this app version(?:\s*\(code 50(?:01|03|05)\))?)\b/i;

export type ProtonCertificateResult = {
  success: boolean;
  code?: string;
  error?: string;
  message?: string;
  retryable?: boolean;
  captchaUrl?: string;
  [key: string]: unknown;
};

export type ProtonCaptchaSolveResult =
  | { ok: true; token: string; method?: ProtonHumanVerificationMethod }
  | { ok: false; code: "CAPTCHA_CANCELLED" | "CAPTCHA_INVALID"; message: string };

export function normalizeProtonCertificateFailure(
  value: unknown,
  fallbackError: string,
): ProtonCertificateResult {
  const fields = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const error = typeof fields.error === "string" && fields.error.trim()
    ? fields.error.trim()
    : fallbackError;
  if (fields.code === "APP_VERSION_UNSUPPORTED") {
    return {
      success: false,
      code: "APP_VERSION_UNSUPPORTED",
      error: "Proton no longer accepts this version of Brisa.",
      retryable: false,
    };
  }
  if (fields.code === "COUNTRY_UNAVAILABLE") {
    return {
      success: false,
      code: "COUNTRY_UNAVAILABLE",
      error: COUNTRY_UNAVAILABLE_MESSAGE,
      retryable: false,
    };
  }
  if (fields.code === "CONFIGURATION_ERROR") {
    return {
      success: false,
      code: "CONFIGURATION_ERROR",
      error: CONFIGURATION_ERROR_MESSAGE,
      retryable: false,
    };
  }
  const code = fields.code === "CAPTCHA_REQUIRED" || fields.code === "CAPTCHA_INVALID"
    ? fields.code
    : undefined;
  if (code) {
    const captchaUrl = typeof fields.captchaUrl === "string" && fields.captchaUrl.length <= 8192
      ? fields.captchaUrl
      : undefined;
    return {
      success: false,
      code,
      error,
      retryable: fields.retryable !== false,
      ...(captchaUrl ? { captchaUrl } : {}),
    };
  }
  if (typeof fields.code === "string" && fields.code.trim() !== "") {
    const known = fields.code.trim() as ProtonCertificateErrorCode;
    if (SAFE_FAILURE_CODES.has(known)) {
      return {
        success: false,
        code: known,
        error,
        retryable: typeof fields.retryable === "boolean" ? fields.retryable : known === "NETWORK_ERROR" || known === "TIMEOUT" || known === "SESSION_PERSISTENCE",
      };
    }
    return { success: false, error };
  }
  const raw = `${typeof fields.error === "string" ? fields.error : ""} ${fallbackError}`;
  if (SESSION_EXPIRED_RE.test(raw)) {
    return {
      success: false,
      code: "INVALID_SESSION",
      error: "The Proton session expired. Sign in again.",
      retryable: false,
    };
  }
  if (COUNTRY_UNAVAILABLE_RE.test(raw)) {
    return {
      success: false,
      code: "COUNTRY_UNAVAILABLE",
      error: COUNTRY_UNAVAILABLE_MESSAGE,
      retryable: false,
    };
  }
  if (APP_VERSION_UNSUPPORTED_RE.test(raw)) {
    return {
      success: false,
      code: "APP_VERSION_UNSUPPORTED",
      error: "Proton no longer accepts this version of Brisa.",
      retryable: false,
    };
  }
  return { success: false, error };
}

