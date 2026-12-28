import { appendFile, mkdir } from "node:fs/promises";

const LOG_DIR = ".takopi-smithers/logs";
let diskUnavailable = false;

export async function ensureLogDir(): Promise<void> {
  await mkdir(LOG_DIR, { recursive: true });
}

// A supervisor may outlive its output stream. Never retry a delivered
// message or stop a health check because the console sink threw.
function writeConsole(entry: string, error: boolean): void {
  try {
    if (error) console.error(entry);
    else console.log(entry);
  } catch {
    // Do not report a sink failure through the same sink.
  }
}

export async function log(message: string, level: "info" | "error" | "warn" = "info"): Promise<void> {
  const timestamp = new Date().toISOString();
  const logEntry = `[${timestamp}] [${level.toUpperCase()}] ${message}\n`;

  // The supervisor awaits log() during shutdown, health checks and restarts.
  // Retry every write, but warn only once per outage and never log recursively.
  try {
    await ensureLogDir();
    await appendFile(`${LOG_DIR}/supervisor.log`, logEntry, "utf8");
    diskUnavailable = false;
  } catch (error) {
    if (!diskUnavailable) {
      diskUnavailable = true;
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const reason = typeof code === "string" && /^E[A-Z0-9]{1,24}$/.test(code) ? code : "unknown";
      writeConsole(`[${timestamp}] [WARN] event=log.write_failed code=${reason} fallback=console`, true);
    }
  }

  writeConsole(logEntry.trim(), level === "error");
}
