import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const WEB_ACCESS_RELAY_CREDENTIALS_FILE = "web-access-relay.json";
const ROOM_ID_BYTES = 18;
const DEVICE_TOKEN_BYTES = 32;

export type WebAccessRelayCredentials = {
  roomId: string;
  deviceToken: string;
};

function isValidCredentials(value: unknown): value is WebAccessRelayCredentials {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.roomId === "string" &&
    /^[A-Za-z0-9_-]{16,64}$/.test(record.roomId) &&
    typeof record.deviceToken === "string" &&
    /^[A-Za-z0-9_-]{43,}$/.test(record.deviceToken) &&
    Buffer.from(record.deviceToken, "base64url").length >= DEVICE_TOKEN_BYTES
  );
}

async function writeCredentialsFile(
  filePath: string,
  credentials: WebAccessRelayCredentials,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify(credentials)}\n`;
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
  await chmod(filePath, 0o600).catch(() => undefined);
}

/**
 * Persistent relay room id and device token in
 * `<data_dir>/web-access-relay.json`, separate from the LAN access token.
 * Callers must never log either value.
 */
export class WebAccessRelayCredentialsStore {
  readonly filePath: string;
  private credentials: WebAccessRelayCredentials | null = null;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, WEB_ACCESS_RELAY_CREDENTIALS_FILE);
  }

  getCredentials(): WebAccessRelayCredentials | null {
    return this.credentials;
  }

  async loadOrCreate(): Promise<WebAccessRelayCredentials> {
    if (this.credentials) return this.credentials;
    try {
      const raw = await readFile(this.filePath, "utf8");
      await chmod(this.filePath, 0o600).catch(() => undefined);
      const parsed: unknown = JSON.parse(raw);
      if (isValidCredentials(parsed)) {
        this.credentials = {
          roomId: parsed.roomId,
          deviceToken: parsed.deviceToken,
        };
        return this.credentials;
      }
    } catch {
      // Missing, unreadable, or malformed file: replace it below.
    }
    return this.rotate();
  }

  async rotate(): Promise<WebAccessRelayCredentials> {
    const credentials: WebAccessRelayCredentials = {
      roomId: randomBytes(ROOM_ID_BYTES).toString("base64url"),
      deviceToken: randomBytes(DEVICE_TOKEN_BYTES).toString("base64url"),
    };
    await writeCredentialsFile(this.filePath, credentials);
    this.credentials = credentials;
    return credentials;
  }
}
