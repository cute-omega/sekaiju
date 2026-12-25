import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const WEB_ACCESS_TOKEN_FILE = "web-access.json";
export const WEB_ACCESS_TOKEN_BYTES = 32;
/** base64url of 32 random bytes is 43 characters. */
const MIN_TOKEN_LENGTH = 43;

/** Validate the stored/generated token shape (32+ random bytes, base64url). */
export function isValidWebAccessToken(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length < MIN_TOKEN_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    return false;
  }
  return Buffer.from(value, "base64url").length >= WEB_ACCESS_TOKEN_BYTES;
}

/**
 * Constant-time bearer token comparison. Length mismatch still performs one
 * comparison so an attacker cannot distinguish a wrong length from a wrong
 * value by timing alone.
 */
export function webAccessTokensEqual(
  provided: string,
  expected: string,
): boolean {
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
}

async function writeTokenFile(filePath: string, token: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify({ token })}\n`;
  const temporary = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, payload, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, filePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  // Windows does not expose POSIX permission bits; the owner-only mode is
  // applied at creation and tightened again where the platform supports it.
  await chmod(filePath, 0o600).catch(() => undefined);
}

/**
 * Persistent web access token in `<data_dir>/web-access.json`.
 *
 * The token is generated on first start when absent and regenerated on
 * rotation. Callers must never log the token value.
 */
export class WebAccessTokenStore {
  readonly filePath: string;
  private token: string | null = null;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, WEB_ACCESS_TOKEN_FILE);
  }

  getToken(): string | null {
    return this.token;
  }

  /** Reuse the stored token when valid; generate and persist one otherwise. */
  async loadOrCreate(): Promise<string> {
    if (this.token) return this.token;
    try {
      const raw = await readFile(this.filePath, "utf8");
      await chmod(this.filePath, 0o600).catch(() => undefined);
      const parsed: unknown = JSON.parse(raw);
      const token =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as { token?: unknown }).token
          : undefined;
      if (isValidWebAccessToken(token)) {
        this.token = token;
        return token;
      }
    } catch {
      // Missing, unreadable, or malformed file: replace it below.
    }
    return this.rotate();
  }

  /** Generate a fresh token and atomically replace the stored file. */
  async rotate(): Promise<string> {
    const token = randomBytes(WEB_ACCESS_TOKEN_BYTES).toString("base64url");
    await writeTokenFile(this.filePath, token);
    this.token = token;
    return token;
  }
}
