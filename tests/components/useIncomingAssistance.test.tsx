import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { startAssistanceHost } from "@/features/remote-assistance/hostWorker";
import {
  assistanceHostStatus,
  assistanceHostStop,
  assistanceHostSync,
  assistanceHostWindow,
} from "@/features/remote-assistance/hostEvents";
import { useIncomingAssistance } from "@/features/remote-assistance/useIncomingAssistance";

const mocks = vi.hoisted(() => ({
  incoming: vi.fn(),
  unattended: vi.fn(),
  acceptUnattended: vi.fn(),
  rejectUnattended: vi.fn(),
  finish: vi.fn(),
  connect: vi.fn(),
  end: vi.fn(),
  emitTo: vi.fn(),
  currentLabel: vi.fn(),
  info: vi.fn(),
  dismiss: vi.fn(),
  handlers: new Map<string, (event: { payload?: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: mocks.currentLabel() }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: mocks.emitTo,
  listen: async (
    name: string,
    handler: (event: { payload?: unknown }) => void,
  ) => {
    mocks.handlers.set(name, handler);
    return () => mocks.handlers.delete(name);
  },
}));
vi.mock("@/features/remote-assistance/accountApi", () => ({
  assistanceAccountApi: {
    incoming: mocks.incoming,
    unattended: mocks.unattended,
    acceptUnattended: mocks.acceptUnattended,
    rejectUnattended: mocks.rejectUnattended,
    finish: mocks.finish,
  },
}));
vi.mock("@/features/remote-assistance/session", () => ({
  RemoteAssistanceSession: class {
    constructor(
      _role: string,
      private handlers: { update: (snapshot: { phase: string }) => void },
    ) {}
    connect = mocks.connect;
    end = () => {
      mocks.end();
      this.handlers.update({ phase: "ended" });
    };
  },
}));
vi.mock("@/lib/toast", () => ({
  toast: { info: mocks.info, dismiss: mocks.dismiss },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => options?.name ?? key,
  }),
}));

const request = { requestId: "request-1", deviceName: "Android tablet" };
const connection = {
  role: "host",
  room: "room",
  ticket: "ticket",
  invite: "invite",
  server: "wss://example.test",
};

describe("incoming desktop assistance notice", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.handlers.clear();
    mocks.incoming.mockResolvedValue([]);
    mocks.unattended.mockResolvedValue({ enabled: false, available: true });
    mocks.finish.mockResolvedValue(undefined);
    mocks.rejectUnattended.mockResolvedValue(undefined);
    mocks.emitTo.mockResolvedValue(undefined);
    mocks.connect.mockResolvedValue(undefined);
  });

  it("does not open a manual review or accept a request in the main window", async () => {
    mocks.incoming.mockResolvedValue([request]);
    mocks.unattended.mockResolvedValue({ enabled: true, available: true });
    renderHook(useIncomingAssistance);
    await waitFor(() =>
      expect(mocks.emitTo).toHaveBeenCalledWith(
        assistanceHostWindow,
        assistanceHostSync,
      ),
    );
    expect(mocks.handlers.has("remote-assistance-incoming")).toBe(false);
    expect(mocks.incoming).not.toHaveBeenCalled();
    expect(mocks.info).not.toHaveBeenCalled();
    expect(mocks.acceptUnattended).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("restores the active worker toast and revokes the exact native request before sending stop", async () => {
    renderHook(useIncomingAssistance);
    await waitFor(() =>
      expect(mocks.emitTo).toHaveBeenCalledWith(
        assistanceHostWindow,
        assistanceHostSync,
      ),
    );
    act(() =>
      mocks.handlers.get(assistanceHostStatus)?.({
        payload: { ready: true, session: request },
      }),
    );
    const [, options] = mocks.info.mock.calls[0];
    expect(options.action.label).toBe("end");
    act(() => mocks.handlers.get("remote-assistance-window-closing")?.({}));
    expect(mocks.dismiss).not.toHaveBeenCalled();
    await act(options.action.onClick);
    expect(mocks.finish).toHaveBeenCalledWith(request.requestId);
    expect(mocks.emitTo).toHaveBeenLastCalledWith(
      assistanceHostWindow,
      assistanceHostStop,
      { requestId: request.requestId },
    );
    expect(mocks.finish.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.emitTo.mock.invocationCallOrder[1],
    );
    act(() =>
      mocks.handlers.get(assistanceHostStatus)?.({ payload: { ready: true } }),
    );
    expect(mocks.dismiss).toHaveBeenCalledWith(options.id);
  });

  function hostEnvironment() {
    const url = window.location.href;
    window.history.replaceState(null, "", "/?remoteAssistanceHost=1");
    const userAgent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Windows NT");
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("RTCPeerConnection", class {});
    mocks.currentLabel.mockReturnValue(assistanceHostWindow);
    return () => {
      vi.unstubAllGlobals();
      userAgent.mockRestore();
      window.history.replaceState(null, "", url);
    };
  }

  it("does not start an automatic host from the main renderer even with the reserved query", () => {
    const restore = hostEnvironment();
    try {
      mocks.currentLabel.mockReturnValue("main");
      expect(startAssistanceHost()).toBeUndefined();
      expect(mocks.handlers.size).toBe(0);
      expect(mocks.acceptUnattended).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("starts the authenticated host grant once and scopes stop to the active request", async () => {
    const restore = hostEnvironment();
    let dispose: (() => void) | undefined;
    try {
      mocks.incoming.mockResolvedValue([request]);
      mocks.unattended.mockResolvedValue({ enabled: true, available: true });
      mocks.acceptUnattended.mockResolvedValue({
        requestId: request.requestId,
        status: "approved",
        connection,
      });
      dispose = startAssistanceHost();
      await waitFor(() =>
        expect(mocks.connect).toHaveBeenCalledWith({
          ...connection,
          unattendedRequestId: request.requestId,
        }),
      );
      act(() =>
        mocks.handlers.get("remote-assistance-incoming")?.({
          payload: request,
        }),
      );
      expect(mocks.acceptUnattended).toHaveBeenCalledTimes(1);
      expect(mocks.acceptUnattended).toHaveBeenCalledWith(request.requestId);
      expect(mocks.emitTo).toHaveBeenCalledWith("main", assistanceHostStatus, {
        ready: true,
        session: request,
      });
      mocks.handlers.get("remote-assistance-window-closing")?.({});
      expect(mocks.end).not.toHaveBeenCalled();
      const extra = { requestId: "busy-request", deviceName: "Second phone" };
      mocks.handlers.get("remote-assistance-incoming")?.({ payload: extra });
      await waitFor(() =>
        expect(mocks.rejectUnattended).toHaveBeenCalledWith(extra.requestId),
      );
      expect(mocks.finish).not.toHaveBeenCalled();
      expect(mocks.end).not.toHaveBeenCalled();
      mocks.handlers.get(assistanceHostStop)?.({
        payload: { requestId: "different-request" },
      });
      expect(mocks.end).not.toHaveBeenCalled();
      mocks.handlers.get(assistanceHostStop)?.({
        payload: { requestId: request.requestId },
      });
      expect(mocks.end).toHaveBeenCalledTimes(1);
      expect(mocks.finish).toHaveBeenCalledWith(request.requestId);
    } finally {
      dispose?.();
      restore();
    }
  });

  it("automatically rejects an unavailable incoming request and sends no manual notice", async () => {
    const restore = hostEnvironment();
    let dispose: (() => void) | undefined;
    try {
      mocks.incoming.mockResolvedValue([request]);
      mocks.unattended.mockResolvedValue({ enabled: true, available: true });
      mocks.acceptUnattended.mockRejectedValue("remoteAssistanceUnavailable");
      dispose = startAssistanceHost();
      await waitFor(() =>
        expect(mocks.rejectUnattended).toHaveBeenCalledWith(request.requestId),
      );
      expect(mocks.acceptUnattended).toHaveBeenCalledTimes(1);
      expect(mocks.connect).not.toHaveBeenCalled();
      expect(mocks.finish).not.toHaveBeenCalled();
      expect(
        mocks.emitTo.mock.calls.every(
          ([, , status]) => !status.manualRequest && !status.session,
        ),
      ).toBe(true);
    } finally {
      dispose?.();
      restore();
    }
  });

  it("cleans up an approval that returns after direct control is disabled", async () => {
    const restore = hostEnvironment();
    let dispose: (() => void) | undefined;
    try {
      let approve!: (value: unknown) => void;
      mocks.incoming.mockResolvedValue([request]);
      mocks.unattended.mockResolvedValue({ enabled: true, available: true });
      mocks.acceptUnattended.mockReturnValue(
        new Promise((resolve) => (approve = resolve)),
      );
      dispose = startAssistanceHost();
      await waitFor(() =>
        expect(mocks.acceptUnattended).toHaveBeenCalledTimes(1),
      );
      mocks.unattended.mockResolvedValue({ enabled: false, available: true });
      mocks.handlers.get("remote-assistance-unattended-changed")?.({});
      approve({ requestId: request.requestId, status: "approved", connection });
      await waitFor(() =>
        expect(mocks.finish).toHaveBeenCalledWith(request.requestId),
      );
      expect(mocks.connect).not.toHaveBeenCalled();
    } finally {
      dispose?.();
      restore();
    }
  });

  it("becomes ready when elevated authorization lists peers in authorizedDeviceIds only", async () => {
    const restore = hostEnvironment();
    let dispose: (() => void) | undefined;
    try {
      mocks.incoming.mockResolvedValue([request]);
      mocks.unattended.mockResolvedValue({
        enabled: true,
        available: true,
        requiresDeviceAuthorization: true,
        authorizedDeviceIds: ["desktop-1"],
      });
      mocks.acceptUnattended.mockResolvedValue({
        requestId: request.requestId,
        status: "approved",
        connection,
      });
      dispose = startAssistanceHost();
      await waitFor(() =>
        expect(mocks.connect).toHaveBeenCalledWith({
          ...connection,
          unattendedRequestId: request.requestId,
        }),
      );
      expect(mocks.acceptUnattended).toHaveBeenCalledWith(request.requestId);
    } finally {
      dispose?.();
      restore();
    }
  });
});
