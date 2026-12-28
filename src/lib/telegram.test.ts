import { test, expect, spyOn } from "bun:test";
import { formatStatusMessage, sendTelegramMessage } from "./telegram";
import { enterTestDirectory } from "../../tests/temp-directory";

test("formatStatusMessage creates valid message", () => {
  const message = formatStatusMessage(
    "test-repo",
    "main",
    "running",
    "Workflow is running smoothly",
    new Date().toISOString()
  );

  expect(message).toContain("test-repo");
  expect(message).toContain("main");
  expect(message).toContain("running");
  expect(message).toContain("Workflow is running smoothly");
  expect(message).toContain("Last heartbeat");
});

test("formatStatusMessage handles null values", () => {
  const message = formatStatusMessage("test-repo", "main", null, null, null);

  expect(message).toContain("test-repo");
  expect(message).toContain("main");
  expect(message).toContain("unknown");
});

test("formatStatusMessage includes status emoji", () => {
  const runningMsg = formatStatusMessage("test-repo", "main", "running", null, null);
  expect(runningMsg).toContain("🟢");

  const errorMsg = formatStatusMessage("test-repo", "main", "error", null, null);
  expect(errorMsg).toContain("🔴");

  const doneMsg = formatStatusMessage("test-repo", "main", "done", null, null);
  expect(doneMsg).toContain("✅");
});

test("formatStatusMessage shows heartbeat age", () => {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const message = formatStatusMessage("test-repo", "main", "running", null, fiveMinutesAgo);

  expect(message).toContain("5m ago");
});

test("Telegram delivery reports outcomes without recording request or response content", async () => {
  const cleanup = enterTestDirectory();
  const token = "synthetic-token";
  const chat = 999123456;
  const message = "private summary\n[ERROR] forged";
  const thread = 888654321;
  const send = (dryRun = false) => sendTelegramMessage(token, chat, message, dryRun, thread);
  const transport = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected call"));
  const out = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    await send(true);
    expect(transport).not.toHaveBeenCalled();
    transport.mockRejectedValueOnce(new Error(`fetch failed https://api.telegram.org/bot${token}/sendMessage`));
    transport.mockResolvedValueOnce(Response.json({ ok: false, description: message, error_code: 429 }, { status: 429 }));
    transport.mockResolvedValueOnce(new Response(message, { status: 502 }));
    transport.mockResolvedValueOnce(Response.json({ ok: "true", error_code: message }));
    transport.mockResolvedValueOnce(Response.json({ ok: true }, { status: 500 }));
    transport.mockResolvedValueOnce(Response.json({ ok: true }));
    const failures: string[] = [];
    for (const reason of ["network", "rejected", "invalid_response", "invalid_response", "rejected"]) {
      const failure = await send().catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toContain(`reason=${reason}`);
      expect(failure.message).not.toContain("event=");
      failures.push(String(failure), String(failure.cause));
    }
    await send();
    expect(transport).toHaveBeenCalledTimes(6);
    expect(JSON.parse(String(transport.mock.calls[5]?.[1]?.body))).toEqual({
      text: message, chat_id: chat, message_thread_id: thread, parse_mode: "Markdown",
    });

    const disk = await Bun.file(".takopi-smithers/logs/supervisor.log").text();
    expect(disk).toContain("outcome=dry_run");
    expect(disk).toMatch(/outcome=sent http_status=200 elapsed_ms=\d+/);
    expect(disk).toContain("http_status=429 api_code=429");
    expect(disk).toContain("http_status=502");
    expect(disk.match(/\[ERROR\]/g)).toHaveLength(5);
    const diagnostics = [disk, ...failures, ...out.mock.calls, ...err.mock.calls].join("\n");
    for (const content of [token, String(chat), "private summary", "forged", String(thread)]) {
      expect(diagnostics).not.toContain(content);
    }
  } finally {
    transport.mockRestore();
    out.mockRestore();
    err.mockRestore();
    cleanup();
  }
});
