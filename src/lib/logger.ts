import { appendFile, mkdir } from "node:fs/promises";

const LOG_DIR = ".takopi-smithers/logs";

export async function ensureLogDir(): Promise<void> {
  await mkdir(LOG_DIR, { recursive: true });
}

export async function log(message: string, level: "info" | "error" | "warn" = "info"): Promise<void> {
  const timestamp = new Date().toISOString();
  const logEntry = `[${timestamp}] [${level.toUpperCase()}] ${message}\n`;

  await ensureLogDir();
  await appendFile(`${LOG_DIR}/supervisor.log`, logEntry, "utf8");

  // Also print to console
  if (level === "error") {
    console.error(logEntry.trim());
  } else {
    console.log(logEntry.trim());
  }
}
