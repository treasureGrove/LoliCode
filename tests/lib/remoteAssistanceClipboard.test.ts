import { webcrypto } from "node:crypto";
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clipboardCapability,
  clipboardFrame,
  clipboardTextError,
  readClipboardRequest,
  ClipboardClient,
} from "@/features/remote-assistance/clipboard";
import { RemoteAssistanceSession } from "@/features/remote-assistance/session";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  isTauri: () => true,
}));
const nonce = "abcdef0123456789abcdef0123456789";
const sample = "文本:😀\r\n\t  ::ok:末尾\n";

function wire(role: "host" | "viewer") {
  const update = vi.fn();
  const session = new RemoteAssistanceSession(role, { update });
  const channel = {
    readyState: "open",
    bufferedAmount: 0,
    send: vi.fn<(message: string) => void>(),
    close: vi.fn(),
    onmessage: (_event: { data: string }) => {},
  };
  Object.assign(session, {
    peer: { connectionState: "connected", close: vi.fn() },
    canGrantControl: () => role === "host",
    qualityAnnounced: true,
    optionsAnnounced: true,
    displayAnnounced: channel,
  });
  (
    session as unknown as { attachChannel(ch: typeof channel): void }
  ).attachChannel(channel);
  return {
    session,
    update,
    channel,
    receive: (data: string) => channel.onmessage({ data }),
  };
}

describe("remote clipboard", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    vi.mocked(invoke)
      .mockReset()
      .mockImplementation(async (cmd) => {
        if (cmd === "begin_remote_assistance_input") return "private-grant";
        if (cmd === "remote_assistance_input_status") return true;
        return null;
      });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("matches the Android wire format and bounds multibyte payloads without truncation", () => {
    const frame = "clipboard-v1:" + nonce + ":17:paste:" + sample;
    expect(clipboardFrame(nonce, 17, "paste", sample)).toBe(frame);
    expect(readClipboardRequest(frame, nonce)).toEqual({
      type: "clipboard",
      id: 17,
      action: "paste",
      text: sample,
    });
    expect(clipboardTextError("界".repeat(4096))).toBeNull();
    expect(clipboardTextError("界".repeat(4097))).toBe("tooLarge");
    expect(clipboardTextError("\ud800")).toBe("invalid");
    for (const suffix of [
      "0:read",
      "1:write",
      "2:read:secret",
      "3:copy:",
      "4:exec",
      "5:paste:\0",
      "6:write:" + "😀".repeat(3073),
    ]) {
      expect(
        readClipboardRequest("clipboard-v1:" + nonce + ":" + suffix, nonce),
      ).toBeUndefined();
    }
  });

  it("does not enable clipboard by legacy handshake alone, and cancels on revocation", async () => {
    const { session, receive, channel } = wire("viewer");
    receive(clipboardCapability + nonce);
    receive("input-enabled");
    receive("input-capabilities:drag,text");
    await expect(session.requestClipboard("read")).rejects.toThrow("denied");
    receive(clipboardCapability + nonce);
    const result = session.requestClipboard("read");
    expect(channel.send).toHaveBeenCalledWith(clipboardFrame(nonce, 1, "read"));
    receive(clipboardFrame(nonce, 2, "ok", sample));
    receive("input-disabled");
    await expect(result).rejects.toThrow("denied");
    receive("input-enabled");
    receive(clipboardFrame(nonce, 1, "ok", sample));
    await expect(session.requestClipboard("paste", sample)).rejects.toThrow(
      "denied",
    );
    session.end();
  });

  it("exchanges long text via the two real channel handlers and suppresses replay", async () => {
    const host = wire("host");
    const viewer = wire("viewer");
    viewer.channel.send.mockImplementation(host.receive);
    host.channel.send.mockImplementation(viewer.receive);
    try {
      await host.session.allowControl();
      const long = sample.repeat(240);
      await expect(
        viewer.session.requestClipboard("paste", long),
      ).resolves.toBeNull();
      const request = viewer.channel.send.mock.calls.at(-1)![0];
      expect(request).not.toContain("private-grant");
      expect(invoke).toHaveBeenCalledWith("remote_assistance_clipboard", {
        token: "private-grant",
        action: "paste",
        text: long,
      });
      host.receive(request);
      expect(
        vi
          .mocked(invoke)
          .mock.calls.filter(([cmd]) => cmd === "remote_assistance_clipboard"),
      ).toHaveLength(1);
      vi.mocked(invoke).mockResolvedValueOnce(long);
      await expect(viewer.session.requestClipboard("copyRead")).resolves.toBe(
        long,
      );
      vi.mocked(invoke).mockRejectedValueOnce("empty");
      await expect(viewer.session.requestClipboard("read")).rejects.toThrow(
        "empty",
      );
      expect(JSON.stringify(viewer.update.mock.calls)).not.toContain("末尾");
      expect(JSON.stringify(host.update.mock.calls)).not.toContain("末尾");
      await host.session.stopControl();
      await host.session.allowControl();
      vi.mocked(invoke).mockClear();
      host.receive(request);
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      viewer.session.end();
      host.session.end();
    }
  });

  it("drops a delayed native read after the host stops input", async () => {
    const host = wire("host");
    try {
      await host.session.allowControl();
      const grant = host.channel.send.mock.calls
        .find(([message]) => message.startsWith(clipboardCapability))![0]
        .slice(clipboardCapability.length);
      let resolve!: (text: string) => void;
      vi.mocked(invoke).mockImplementationOnce(
        () =>
          new Promise<string>((done) => {
            resolve = done;
          }),
      );
      host.receive(clipboardFrame(grant, 1, "read"));
      await host.session.stopControl();
      resolve(sample);
      await Promise.resolve();
      expect(host.channel.send.mock.calls.flat().join("")).not.toContain(
        "末尾",
      );
    } finally {
      host.session.end();
    }
  });

  it("times out without retrying paste or consuming a late response for the next request", async () => {
    vi.useFakeTimers();
    const send = vi.fn(() => true);
    const client = new ClipboardClient();
    const rejected = expect(
      client.request(nonce, send, "paste", sample),
    ).rejects.toThrow("timeout");
    await expect(client.request(nonce, send, "read")).rejects.toThrow(
      "unavailable",
    );
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(send).toHaveBeenCalledTimes(1);
    const pending = client.request(nonce, send, "read");
    client.receive(clipboardFrame(nonce, 1, "ok", sample), nonce);
    client.receive(clipboardFrame(nonce, 2, "ok", "fresh"), nonce);
    await expect(pending).resolves.toBe("fresh");
  });
});
