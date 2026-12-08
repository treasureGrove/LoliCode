import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { RemoteAssistancePanel } from "@/features/remote-assistance/RemoteAssistancePanel";
import type { AccountAssistanceConnection } from "@/features/remote-assistance/accountApi";
import type { AssistanceSnapshot } from "@/features/remote-assistance/session";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  share: vi.fn(),
  allow: vi.fn(),
  quality: vi.fn(),
  end: vi.fn(),
  finish: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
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
    private snapshot: AssistanceSnapshot = {
      role: "host",
      phase: "approval",
      path: null,
      stream: null,
      expiresAt: null,
      turn: true,
      canControl: false,
      control: false,
      channelReady: false,
      controlRequested: false,
      qualityMode: "auto",
      qualityPending: null,
      qualityRejected: false,
      stats: null,
      error: null,
    };
    constructor(
      _role: string,
      private readonly callbacks: {
        update: (snapshot: AssistanceSnapshot) => void;
      },
    ) {}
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
