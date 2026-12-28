import { log } from "./logger";

interface TelegramResponse {
  ok: boolean;
  error_code?: unknown;
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: number,
  message: string,
  dryRun: boolean = false,
  messageThreadId?: number
): Promise<void> {
  if (dryRun) {
    await log("event=telegram.delivery outcome=dry_run");
    return;
  }

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

  const body: Record<string, string | number> = {
    chat_id: chatId,
    text: message,
    parse_mode: "Markdown",
  };

  if (messageThreadId !== undefined) {
    body.message_thread_id = messageThreadId;
  }

  // Request URLs contain the token. Neither transport errors nor response
  // descriptions are safe to pass through to callers that log exceptions.
  const started = Bun.nanoseconds();
  const elapsedMs = () => Math.round((Bun.nanoseconds() - started) / 1e6);
  async function fail(
    reason: "network" | "invalid_response" | "rejected",
    status?: number,
    code?: unknown
  ): Promise<never> {
    let diagnostic = `reason=${reason}`;
    if (status !== undefined) diagnostic += ` http_status=${status}`;
    if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) {
      diagnostic += ` api_code=${code}`;
    }
    await log(`event=telegram.delivery outcome=failed ${diagnostic} elapsed_ms=${elapsedMs()}`, "error");
    // Callers may log the error with operation context. Keep the event ID unique.
    throw new Error(`Telegram delivery failed (${diagnostic})`);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return fail("network");
  }

  let data: TelegramResponse;
  try {
    data = (await response.json()) as TelegramResponse;
  } catch {
    return fail("invalid_response", response.status);
  }

  if (typeof data?.ok !== "boolean") return fail("invalid_response", response.status);
  if (!response.ok || !data.ok) return fail("rejected", response.status, data.error_code);
  await log(`event=telegram.delivery outcome=sent http_status=${response.status} elapsed_ms=${elapsedMs()}`);
}

export function formatStatusMessage(
  repoName: string,
  branch: string,
  status: string | null,
  summary: string | null,
  heartbeat: string | null
): string {
  const timestamp = new Date().toISOString();
  const statusEmoji = getStatusEmoji(status);

  let message = `${statusEmoji} **${repoName}** (${branch})\n`;
  message += `\n_${timestamp}_\n`;
  message += `\n**Status:** ${status || "unknown"}`;

  if (summary) {
    message += `\n\n${summary}`;
  }

  if (heartbeat) {
    const age = getHeartbeatAge(heartbeat);
    message += `\n\n💓 Last heartbeat: ${age}`;
  }

  return message;
}

function getStatusEmoji(status: string | null): string {
  switch (status) {
    case "running":
      return "🟢";
    case "idle":
      return "🟡";
    case "error":
      return "🔴";
    case "done":
      return "✅";
    default:
      return "❓";
  }
}

function getHeartbeatAge(heartbeat: string): string {
  try {
    const heartbeatTime = new Date(heartbeat).getTime();
    const now = Date.now();
    const ageSeconds = Math.floor((now - heartbeatTime) / 1000);

    if (ageSeconds < 60) {
      return `${ageSeconds}s ago`;
    } else if (ageSeconds < 3600) {
      return `${Math.floor(ageSeconds / 60)}m ago`;
    } else {
      return `${Math.floor(ageSeconds / 3600)}h ago`;
    }
  } catch {
    return heartbeat;
  }
}
