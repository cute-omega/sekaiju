import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getModuleDirectory } from "../module-path";

export type ComputerActionRequest = {
  action: string;
  [key: string]: unknown;
};

export type CuaHelper = {
  request(request: ComputerActionRequest, timeoutMs?: number): Promise<unknown>;
  stop(): void;
  isRunning(): boolean;
  stderrTail?(): string[];
};

export class CuaHelperError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CuaHelperError";
    this.code = code;
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type CuaHelperClientOptions = {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
};

/**
 * Persistent NDJSON client for the Windows PowerShell CUA helper.
 * One line in: `{ id, request }`; one line out: `{ id, ok, result|error }`.
 */
export class CuaHelperClient implements CuaHelper {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private stderrLines: string[] = [];

  private readonly options: CuaHelperClientOptions;

  constructor(options: CuaHelperClientOptions) {
    this.options = options;
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  stderrTail(): string[] {
    return [...this.stderrLines];
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const child = spawn(this.options.command, this.options.args, {
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      env: this.options.env ?? process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      for (const raw of String(chunk).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        this.stderrLines.push(line.slice(0, 300));
        if (this.stderrLines.length > 20) this.stderrLines.shift();
        this.options.onStderr?.(line.slice(0, 300));
      }
    });
    child.on("error", (error: Error) => {
      if (this.child === child) this.child = null;
      this.rejectPending(new CuaHelperError("HELPER_UNAVAILABLE", `computer helper failed: ${error.message}`));
    });
    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child === child) this.child = null;
      this.rejectPending(
        new CuaHelperError(
          "HELPER_EXITED",
          `computer helper exited${code !== null ? ` with code ${code}` : ""}${signal ? ` (${signal})` : ""}`,
        ),
      );
    });
    return child;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: {
        id?: unknown;
        ok?: unknown;
        result?: unknown;
        errorCode?: unknown;
        error?: unknown;
      };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const id = String(message.id ?? "");
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message.result ?? null);
      } else {
        pending.reject(
          new CuaHelperError(
            typeof message.errorCode === "string" && message.errorCode
              ? message.errorCode
              : "TOOL_FAILED",
            typeof message.error === "string" && message.error
              ? message.error
              : "computer helper action failed",
          ),
        );
      }
    }
  }

  private rejectPending(error: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const item of pending) {
      clearTimeout(item.timer);
      item.reject(error);
    }
  }

  request(request: ComputerActionRequest, timeoutMs = 30_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.ensureStarted();
      } catch (error) {
        reject(
          error instanceof Error
            ? error
            : new CuaHelperError("HELPER_UNAVAILABLE", String(error)),
        );
        return;
      }
      const id = String(this.nextId++);
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.reject(new CuaHelperError("TOOL_TIMEOUT", "computer helper timed out"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const line = `${JSON.stringify({ id, request })}\n`;
      try {
        child.stdin.write(line, (error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(
            new CuaHelperError("HELPER_UNAVAILABLE", `computer helper write failed: ${error.message}`),
          );
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          new CuaHelperError(
            "HELPER_UNAVAILABLE",
            `computer helper write failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.buffer = "";
    this.rejectPending(new CuaHelperError("HELPER_STOPPED", "computer helper was stopped"));
    if (child) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      try {
        child.stdin.destroy();
      } catch {
        // Ignore closed streams.
      }
    }
  }
}

/** Resolve the packaged/development PowerShell helper beside app resources. */
export function resolveCuaScriptPath(moduleUrl = import.meta.url): string | null {
  const moduleDirectory = getModuleDirectory(moduleUrl);
  const candidates = [
    join(process.resourcesPath || "", "cua", "win-cua.ps1"),
    join(moduleDirectory, "../../../resources/cua/win-cua.ps1"),
    join(moduleDirectory, "../../../../apps/desktop/resources/cua/win-cua.ps1"),
    join(moduleDirectory, "../../resources/cua/win-cua.ps1"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export function createDefaultCuaHelper(
  onStderr?: (line: string) => void,
  moduleUrl = import.meta.url,
): CuaHelper {
  if (process.platform !== "win32") {
    throw new CuaHelperError("NOT_SUPPORTED", "computer use is only supported on Windows");
  }
  const scriptPath = resolveCuaScriptPath(moduleUrl);
  if (!scriptPath) {
    throw new CuaHelperError("HELPER_UNAVAILABLE", "Windows computer-use helper script was not found");
  }
  const powershell =
    process.env.PI_DESKTOP_CUA_POWERSHELL?.trim() || "powershell.exe";
  return new CuaHelperClient({
    command: powershell,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
    ],
    onStderr,
  });
}
