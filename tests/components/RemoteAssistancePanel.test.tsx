import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteAssistancePanel } from "@/features/remote-assistance/RemoteAssistancePanel";
import type { AccountAssistanceConnection } from "@/features/remote-assistance/accountApi";
import type { AssistanceSnapshot } from "@/features/remote-assistance/session";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  share: vi.fn(),
  allow: vi.fn(),
  quality: vi.fn(),
  sendInput: vi.fn(),
  patch: vi.fn<(value: Partial<AssistanceSnapshot>) => void>(),
  requestClipboard: vi.fn(
    async (_action: string, _text?: string): Promise<string | null> => null,
  ),
  invoke: vi.fn(async () => true),
  readText: vi.fn(async () => "local"),
  writeText: vi.fn(async (_text: string) => {}),
  end: vi.fn(),
  finish: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/features/remote-assistance/accountApi", () => ({
  assistanceAccountApi: { finish: mocks.finish },
}));

vi.mock("@/features/remote-assistance/AccountAssistanceRoster", () => ({
  AccountAssistanceRoster: ({
    onConnect,
    locked,
  }: {
    onConnect: (id: string, connection: AccountAssistanceConnection) => void;
    locked: boolean;
  }) => (
    <button
      type="button"
      disabled={locked}
      onClick={() =>
        onConnect("android-request", {
          room: "room",
          role: "host",
          ticket: "ticket",
          invite: "invite",
          server: "wss://example.invalid/signal",
        })
      }
    >
      Simulate invalid account host grant
    </button>
  ),
}));

vi.mock("@/features/remote-assistance/session", () => ({
  RemoteAssistanceSession: class {
    requestClipboard = mocks.requestClipboard;
    sendInput = mocks.sendInput;
    private snapshot: AssistanceSnapshot = {
      role: "host",
      phase: "approval",
      path: null,
      stream: null,
      expiresAt: null,
      turn: true,
      canControl: false,
      control: false,
      clipboardAvailable: false,
      extendedInput: false,
      channelReady: false,
      controlRequested: false,
      qualityMode: "auto",
      qualityPending: null,
      qualityRejected: false,
      stats: null,
      error: null,
    };
    constructor(
      role: AssistanceSnapshot["role"],
      private readonly callbacks: {
        update: (snapshot: AssistanceSnapshot) => void;
      },
    ) {
      if (role === "viewer") {
        this.snapshot = {
          ...this.snapshot,
          role,
          phase: "connected",
          channelReady: true,
          control: true,
          stream: {} as MediaStream,
        };
        mocks.patch.mockImplementation((patch) => {
          this.snapshot = { ...this.snapshot, ...patch };
          this.callbacks.update(this.snapshot);
        });
      }
    }
    async connect(options: AccountAssistanceConnection) {
      mocks.connect(options);
      this.callbacks.update(this.snapshot);
    }
    async startShare() {
      mocks.share();
      this.snapshot = {
        ...this.snapshot,
        phase: "connected",
        path: "direct",
        canControl: true,
        channelReady: true,
        stats: {
          rttMs: 42,
          bitrateKbps: 1536,
          lossPermille: 7,
          jitterMs: 4,
          fps: 24,
        },
      };
      this.callbacks.update(this.snapshot);
    }
    async allowControl() {
      mocks.allow();
      this.snapshot = { ...this.snapshot, control: true };
      this.callbacks.update(this.snapshot);
    }
    async changeQuality(mode: AssistanceSnapshot["qualityMode"]) {
      mocks.quality(mode);
      this.callbacks.update({ ...this.snapshot, qualityMode: mode });
    }
    end() {
      mocks.end();
    }
  },
}));

it("rejects an account host grant in the panel and retains invite-only sharing and control consent", async () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("RTCPeerConnection", vi.fn());
  try {
    const view = render(<RemoteAssistancePanel />);
    expect(
      screen.getByRole("heading", { name: "workspace.title" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "workspace.allDevices" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "workspace.session" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Simulate invalid account host grant"));
    expect(mocks.connect).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "workspace.inviteMode" }),
    );
    fireEvent.change(screen.getByLabelText("server"), {
      target: { value: "wss://example.invalid/signal" },
    });
    fireEvent.click(screen.getByRole("button", { name: "create" }));
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText("Simulate invalid account host grant"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "workspace.session" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "workspace.allDevices" }),
    ).not.toBeInTheDocument();
    expect(mocks.share).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "chooseScreen" }));
    });
    expect(mocks.share).toHaveBeenCalledTimes(1);
    expect(screen.getByText("42 ms")).toBeInTheDocument();
    expect(screen.getByText("1536 kbps")).toBeInTheDocument();
    const quality = screen.getByRole("combobox", { name: "telemetry.quality" });
    fireEvent.change(quality, { target: { value: "4m" } });
    expect(mocks.quality).toHaveBeenCalledWith("4m");
    expect(quality).toHaveValue("4m");
    expect(mocks.allow).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "allowControl" }));
    });
    expect(mocks.allow).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("clipboard.title")).not.toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "revokeControl" }),
    ).toBeInTheDocument();
    view.unmount();
    await waitFor(() => expect(mocks.finish).not.toHaveBeenCalled());
    expect(mocks.end).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("viewer controls", () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const click = (key: string) =>
    fireEvent.click(screen.getByRole("button", { name: `clipboard.${key}` }));

  beforeEach(() => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("RTCPeerConnection", vi.fn());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: mocks.readText, writeText: mocks.writeText },
    });
    render(<RemoteAssistancePanel />);
    fireEvent.click(
      screen.getByRole("button", { name: "workspace.inviteMode" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "viewer" }));
    fireEvent.change(screen.getByLabelText("server"), {
      target: { value: "wss://example.invalid/signal" },
    });
    fireEvent.change(screen.getByLabelText("invite"), {
      target: { value: "invite" },
    });
    fireEvent.click(screen.getByRole("button", { name: "join" }));
    expect(screen.queryByText("clipboard.title")).not.toBeInTheDocument();
    act(() => mocks.patch({ clipboardAvailable: true }));
  });
  afterEach(() => {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else Reflect.deleteProperty(navigator, "clipboard");
    vi.unstubAllGlobals();
  });

  function desktopMouse() {
    const video = screen.getByLabelText("stream");
    Object.defineProperties(video, {
      videoWidth: { value: 1920 },
      videoHeight: { value: 1080 },
      getBoundingClientRect: {
        value: () => ({ width: 800, height: 600, left: 10, top: 20 }),
      },
    });
    return (
      phase: "down" | "move" | "up" | "cancel",
      clientX: number,
      clientY: number,
      button = 0,
    ) => {
      const event = new MouseEvent(`pointer${phase}`, {
        clientX,
        clientY,
        button,
        bubbles: true,
        cancelable: true,
      });
      fireEvent(
        video,
        Object.assign(event, { pointerId: 7, pointerType: "mouse" }),
      );
    };
  }

  it("sends an atomic drag on release and treats small movements as clicks", () => {
    const mouse = desktopMouse();
    act(() => mocks.patch({ extendedInput: true }));
    mouse("down", 210, 185);
    mouse("move", 410, 320);
    expect(mocks.sendInput).not.toHaveBeenCalled();
    mouse("up", 610, 455);
    expect(mocks.sendInput).toHaveBeenCalledWith({
      type: "drag",
      x: 0.25,
      y: 0.2,
      toX: 0.75,
      toY: 0.8,
    });
    mouse("down", 210, 185);
    mouse("up", 212, 186);
    expect(mocks.sendInput).toHaveBeenLastCalledWith({
      type: "click",
      x: 0.25,
      y: 0.2,
      button: "left",
    });
    expect(mocks.sendInput).toHaveBeenCalledTimes(2);
  });

  it("keeps legacy clicks immediate and discards drags outside the shared frame or after cancellation", () => {
    const mouse = desktopMouse();
    mouse("down", 210, 185);
    expect(mocks.sendInput).toHaveBeenCalledWith({
      type: "click",
      x: 0.25,
      y: 0.2,
      button: "left",
    });
    mouse("up", 610, 455);
    act(() => mocks.patch({ extendedInput: true }));
    mouse("down", 210, 185, 2);
    expect(mocks.sendInput).toHaveBeenLastCalledWith({
      type: "click",
      x: 0.25,
      y: 0.2,
      button: "right",
    });
    mouse("down", 210, 50);
    mouse("up", 610, 455);
    mouse("down", 210, 185);
    mouse("up", 820, 455);
    mouse("down", 210, 185);
    mouse("cancel", 410, 320);
    mouse("up", 610, 455);
    mouse("down", 210, 185);
    fireEvent(window, new Event("blur"));
    mouse("up", 610, 455);
    mouse("down", 210, 185);
    act(() => {
      mocks.patch({ control: false });
      mocks.patch({ control: true });
    });
    mouse("up", 610, 455);
    mouse("down", 210, 185);
    act(() => mocks.patch({ stream: {} as MediaStream }));
    mouse("up", 610, 455);
    expect(mocks.sendInput).toHaveBeenCalledTimes(2);
  });

  it("only exchanges text on request, distinguishing upload, paste, and download", async () => {
    click("title");
    expect(mocks.readText).not.toHaveBeenCalled();
    expect(mocks.requestClipboard).not.toHaveBeenCalled();
    const text = "保留换行\n  🚀 ";
    mocks.readText.mockResolvedValueOnce(text);
    click("write");
    expect(await screen.findByText("clipboard.sent")).toBeVisible();
    expect(mocks.requestClipboard).toHaveBeenCalledWith("write", text);
    click("sendPaste");
    expect(await screen.findByText("clipboard.pasteSent")).toBeVisible();
    expect(mocks.requestClipboard).toHaveBeenCalledWith("paste", "local");
    mocks.requestClipboard.mockResolvedValueOnce("remote");
    click("read");
    expect(await screen.findByText("clipboard.received")).toBeVisible();
    expect(mocks.invoke).toHaveBeenCalledWith("copy_text_to_clipboard", {
      text: "remote",
    });
    expect(screen.queryByText("remote")).not.toBeInTheDocument();
    mocks.requestClipboard.mockResolvedValueOnce("selection");
    mocks.invoke.mockRejectedValueOnce(new Error("native unavailable"));
    click("copyRead");
    expect(await screen.findByText("clipboard.received")).toBeVisible();
    expect(mocks.requestClipboard).toHaveBeenLastCalledWith("copyRead");
    expect(mocks.writeText).toHaveBeenCalledWith("selection");
  });

  it("supports manual paste into the menu when a WebView rejects reading text", async () => {
    mocks.readText.mockRejectedValueOnce(new Error("permission"));
    click("title");
    click("sendPaste");
    const target = await screen.findByLabelText("clipboard.manual");
    expect(mocks.requestClipboard).not.toHaveBeenCalled();
    fireEvent.paste(target, { clipboardData: { getData: () => "manual" } });
    expect(await screen.findByText("clipboard.pasteSent")).toBeVisible();
    expect(mocks.requestClipboard).toHaveBeenCalledWith("paste", "manual");
    expect(mocks.readText).toHaveBeenCalledTimes(1);
  });

  it("rejects empty, invalid and oversized clipboard text and reports a timeout", async () => {
    click("title");
    for (const [value, reason] of [
      ["", "empty"],
      ["a\0b", "invalid"],
      ["字".repeat(4097), "tooLarge"],
    ]) {
      mocks.readText.mockResolvedValueOnce(value);
      click("write");
      expect(await screen.findByText(`clipboard.${reason}`)).toBeVisible();
    }
    expect(mocks.requestClipboard).not.toHaveBeenCalled();
    mocks.requestClipboard.mockRejectedValueOnce(new Error("timeout"));
    click("read");
    expect(await screen.findByText("clipboard.timeout")).toBeVisible();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("routes only supported remote shortcuts and never reads local text for Ctrl+V", async () => {
    const video = screen.getByLabelText("stream");
    video.focus();
    for (const [code, action] of [
      ["KeyA", "selectAll"],
      ["KeyC", "copy"],
      ["KeyV", "paste"],
      ["KeyZ", "undo"],
      ["KeyY", "redo"],
    ]) {
      await act(async () => {
        expect(fireEvent.keyDown(video, { ctrlKey: true, code })).toBe(false);
      });
      expect(mocks.requestClipboard).toHaveBeenLastCalledWith(action);
    }
    fireEvent.keyDown(video, { ctrlKey: true, code: "KeyV", repeat: true });
    fireEvent.keyDown(video, { ctrlKey: true, code: "KeyF" });
    act(() => mocks.patch({ control: false }));
    expect(screen.queryByText("clipboard.title")).not.toBeInTheDocument();
    fireEvent.keyDown(video, { ctrlKey: true, code: "KeyV" });
    expect(mocks.requestClipboard).toHaveBeenCalledTimes(5);
    expect(mocks.readText).not.toHaveBeenCalled();
  });

  it("ignores a late OS permission result and a late host reply after control is revoked", async () => {
    const revokeAndGrant = () =>
      act(() => {
        mocks.patch({ control: false });
        mocks.patch({ control: true });
      });
    click("title");
    let release!: (text: string) => void;
    mocks.readText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    click("write");
    revokeAndGrant();
    await act(async () => release("stale local text"));
    expect(mocks.requestClipboard).not.toHaveBeenCalled();
    mocks.requestClipboard.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    click("read");
    expect(
      screen.getByRole("button", { name: "clipboard.write" }),
    ).toBeDisabled();
    revokeAndGrant();
    await act(async () => release("stale remote text"));
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.writeText).not.toHaveBeenCalled();
  });
});
