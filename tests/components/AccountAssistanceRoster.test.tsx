import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountAssistanceRoster } from "@/features/remote-assistance/AccountAssistanceRoster";
import type {
  AccountAssistanceConnection,
  AssistanceDirectory,
} from "@/features/remote-assistance/accountApi";

const api = vi.hoisted(() => ({
  presence: vi.fn(),
  offline: vi.fn(),
  unattended: vi.fn(),
  setUnattended: vi.fn(),
  setAccountLogin: vi.fn(),
  authorizeElevatedDevice: vi.fn(),
  revokeElevatedDevice: vi.fn(),
  request: vi.fn(),
  finish: vi.fn(),
  events: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@/features/remote-assistance/accountApi", () => ({
  assistanceAccountApi: api,
}));
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: async () => undefined,
  listen: async (
    event: string,
    handler: (event: { payload: unknown }) => void,
  ) => {
    api.events.set(event, handler);
    return () => api.events.delete(event);
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/useLolicodeAccount", () => ({
  useLolicodeAccount: () => ({
    account: { id: "7", displayName: "My account" },
    isLoading: false,
  }),
}));

const device = (deviceId: string, online = true) => ({
  deviceId,
  deviceName: deviceId,
  kind: "desktop" as const,
  online,
  lastSeenAt: Date.now(),
});
const host = device("Windows host");
const viewer = device("Remote viewer");
const incoming = {
  requestId: "incoming",
  host,
  viewer,
  status: "pending" as const,
  expiresAt: Date.now() + 60_000,
};
const connection: AccountAssistanceConnection = {
  room: "room",
  role: "host",
  ticket: "ticket",
  server: "wss://lolicode.com/desktop-assistance/signal",
  invite: "invite",
};

describe("desktop assistance account devices", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.events.clear();
    api.offline.mockResolvedValue(undefined);
    api.unattended.mockResolvedValue({ enabled: true, available: true });
  });

  it("shows the default-on preference and allows opting out while direct control is unavailable", async () => {
    const agent = vi.spyOn(navigator, "userAgent", "get");
    agent.mockReturnValue("Windows");
    api.presence.mockResolvedValue({
      device: host,
      devices: [host, viewer],
      requests: [incoming],
    });
    api.unattended.mockResolvedValue({ enabled: true, available: false });
    api.setUnattended.mockResolvedValue({ enabled: false, available: false });
    try {
      render(<AccountAssistanceRoster onConnect={vi.fn()} />);
      const setting = await screen.findByRole("switch", {
        name: "account.unattended",
      });
      expect(setting).toBeChecked();
      expect(setting).toBeEnabled();
      expect(setting).toHaveAccessibleDescription(
        "account.unattendedHelp account.unattendedPrivileges",
      );
      expect(
        screen.queryByRole("button", { name: "account.approve" }),
      ).not.toBeInTheDocument();
      fireEvent.click(setting);
      await waitFor(() => expect(setting).not.toBeChecked());
      expect(api.setUnattended).toHaveBeenCalledWith(false);
    } finally {
      agent.mockRestore();
    }
  });

  it("shows loading while the native worker prepares the first cached roster", async () => {
    api.presence.mockRejectedValue("remoteAssistancePending");
    render(<AccountAssistanceRoster onConnect={vi.fn()} />);
    await waitFor(() => expect(api.presence).toHaveBeenCalledTimes(1));
    expect(screen.getByText("account.loadingDevices")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the account-login authorization mode selected after direct control is turned off", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Windows");
    const tablet = { ...device("Android tablet"), kind: "phone" as const };
    const available = {
      enabled: true,
      available: true,
      requiresDeviceAuthorization: true,
      authorizedDeviceId: tablet.deviceId,
      accountLoginAvailable: true,
    };
    const configured = {
      ...available,
      accountLoginConfigured: true,
      accountLoginEnabled: true,
    };
    api.presence.mockResolvedValue({
      device: host,
      devices: [host, tablet],
      requests: [],
    });
    api.unattended.mockResolvedValue(available);
    api.setAccountLogin
      .mockResolvedValueOnce(configured)
      .mockResolvedValueOnce({
        ...configured,
        enabled: false,
        accountLoginEnabled: false,
      })
      .mockResolvedValueOnce(configured);
    try {
      render(<AccountAssistanceRoster onConnect={vi.fn()} />);
      fireEvent.click(
        await screen.findByRole("button", {
          name: "account.enableAccountLogin",
        }),
      );
      const toggle = await screen.findByRole("switch", {
        name: "account.unattended",
      });
      await waitFor(() =>
        expect(toggle).toHaveAccessibleDescription("account.accountLoginHelp"),
      );
      expect(
        screen.queryByRole("button", {
          name: "account.revokeDeviceAuthorization",
        }),
      ).toBeNull();
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).not.toBeChecked());
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(api.setAccountLogin.mock.calls).toEqual([[true], [false], [true]]);
      expect(api.setUnattended).not.toHaveBeenCalled();
    } finally {
      agent.mockRestore();
    }
  });

  it("starts a new standard Windows host with the one-time account-login switch off", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Windows");
    const initial = {
      enabled: false,
      available: false,
      accountLoginAvailable: true,
    };
    api.unattended.mockResolvedValue(initial);
    api.presence.mockResolvedValue({
      device: host,
      devices: [host],
      requests: [],
    });
    api.setAccountLogin.mockResolvedValue({
      ...initial,
      enabled: true,
      available: true,
      accountLoginEnabled: true,
      accountLoginConfigured: true,
    });
    try {
      render(<AccountAssistanceRoster onConnect={vi.fn()} />);
      const toggle = await screen.findByRole("switch", {
        name: "account.unattended",
      });
      expect(toggle).not.toBeChecked();
      expect(toggle).toHaveAccessibleDescription("account.accountLoginHelp");
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(api.setAccountLogin).toHaveBeenCalledWith(true);
      expect(api.setUnattended).not.toHaveBeenCalled();
    } finally {
      agent.mockRestore();
    }
  });

  it("uses the account-login switch for a host with inherited direct-control authorization", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Windows");
    const inherited = {
      enabled: true,
      available: true,
      requiresDeviceAuthorization: false,
      accountLoginAvailable: true,
      accountLoginEnabled: true,
      accountLoginConfigured: false,
    };
    api.unattended.mockResolvedValue(inherited);
    api.presence.mockResolvedValue({
      device: host,
      devices: [host],
      requests: [],
    });
    api.setAccountLogin.mockResolvedValue({
      ...inherited,
      enabled: false,
      accountLoginEnabled: false,
      accountLoginConfigured: true,
    });
    try {
      render(<AccountAssistanceRoster onConnect={vi.fn()} />);
      const toggle = await screen.findByRole("switch", {
        name: "account.unattended",
      });
      expect(toggle).toBeChecked();
      expect(toggle).toHaveAccessibleDescription("account.accountLoginHelp");
      expect(
        screen.queryByRole("button", { name: "account.enableAccountLogin" }),
      ).toBeNull();
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).not.toBeChecked());
      expect(api.setAccountLogin).toHaveBeenCalledWith(false);
      expect(api.setUnattended).not.toHaveBeenCalled();
    } finally {
      agent.mockRestore();
    }
  });

  it("authorizes online desktop and mobile devices with native consent and lets the host revoke them individually", async () => {
    const agent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Windows");
    const tablet = { ...device("Android tablet"), kind: "phone" };
    const otherPhone = { ...device("Second phone"), kind: "phone" };
    const offlinePhone = { ...device("Offline phone", false), kind: "phone" };
    const available = {
      enabled: true,
      available: true,
      requiresDeviceAuthorization: true,
    };
    api.unattended.mockResolvedValue(available);
    api.authorizeElevatedDevice
      .mockResolvedValueOnce({
        ...available,
        authorizedDeviceId: tablet.deviceId,
        authorizedDeviceIds: [tablet.deviceId],
      })
      .mockResolvedValueOnce({
        ...available,
        authorizedDeviceId: tablet.deviceId,
        authorizedDeviceIds: [tablet.deviceId, viewer.deviceId],
      });
    api.revokeElevatedDevice.mockResolvedValue({
      ...available,
      authorizedDeviceId: viewer.deviceId,
      authorizedDeviceIds: [viewer.deviceId],
    });
    api.presence.mockResolvedValue({
      device: host,
      devices: [host, viewer, tablet, otherPhone, offlinePhone],
      requests: [incoming],
    });
    try {
      const onConnect = vi.fn();
      render(<AccountAssistanceRoster onConnect={onConnect} />);
      const row = (name: string) =>
        within(screen.getByText(name).closest("li")!);
      const authorize = "account.authorizeDevice";
      const setting = await screen.findByRole("switch", {
        name: "account.unattended",
      });
      expect(setting).toHaveAccessibleDescription(
        "account.unattendedAuthorizedHelp account.unattendedAuthorizeFirst",
      );
      expect(
        screen.getByText("account.unattendedAuthorizeFirst"),
      ).toBeInTheDocument();
      await screen.findByText(tablet.deviceName);
      await row(tablet.deviceName).findByRole("button", { name: authorize });
      await row(viewer.deviceName).findByRole("button", { name: authorize });
      expect(
        row(offlinePhone.deviceName).queryByRole("button", { name: authorize }),
      ).not.toBeInTheDocument();
      expect(api.authorizeElevatedDevice).not.toHaveBeenCalled();

      const hostStatus = (session?: {
        requestId: string;
        deviceName: string;
      }) =>
        act(() =>
          api.events.get("remote-assistance-host-status")?.({
            payload: { ready: true, session },
          }),
        );
      hostStatus({
        requestId: incoming.requestId,
        deviceName: tablet.deviceName,
      });
      expect(
        screen.queryByRole("button", { name: authorize }),
      ).not.toBeInTheDocument();
      hostStatus();
      fireEvent.click(
        row(tablet.deviceName).getByRole("button", { name: authorize }),
      );
      const revoke = await row(tablet.deviceName).findByRole("button", {
        name: "account.revokeDeviceAuthorization",
      });
      expect(
        row(tablet.deviceName).getByText(/account.deviceAuthorized/),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("account.unattendedAuthorizeFirst"),
      ).not.toBeInTheDocument();
      expect(api.authorizeElevatedDevice).toHaveBeenCalledTimes(1);
      expect(api.authorizeElevatedDevice).toHaveBeenCalledWith(tablet.deviceId);
      // Other online devices (including desktops) can still be authorized.
      fireEvent.click(
        row(viewer.deviceName).getByRole("button", { name: authorize }),
      );
      await row(viewer.deviceName).findByRole("button", {
        name: "account.revokeDeviceAuthorization",
      });
      expect(api.authorizeElevatedDevice).toHaveBeenCalledWith(viewer.deviceId);

      hostStatus({
        requestId: incoming.requestId,
        deviceName: tablet.deviceName,
      });
      fireEvent.click(revoke);
      await waitFor(() => expect(revoke).not.toBeInTheDocument());
      expect(api.revokeElevatedDevice).toHaveBeenCalledTimes(1);
      expect(api.revokeElevatedDevice).toHaveBeenCalledWith(tablet.deviceId);
      expect(onConnect).not.toHaveBeenCalled();
      expect(api.request).not.toHaveBeenCalled();
    } finally {
      agent.mockRestore();
    }
  });

  it("prompts to sign in again when device login grant authorization expires", async () => {
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [host],
      requests: [],
    });
    api.request.mockRejectedValue("remoteAssistanceSignInAgain");
    render(<AccountAssistanceRoster onConnect={vi.fn()} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "account.connect" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "account.signInAgain",
    );
  });

  it("selects device details from the sidebar without starting a connection", async () => {
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [viewer, host, { ...device("Tablet"), kind: "phone" }],
      requests: [],
    });
    api.request.mockResolvedValue(incoming);
    const rail = document.createElement("div");
    document.body.append(rail);
    const view = render(
      <AccountAssistanceRoster navigationHost={rail} onConnect={vi.fn()} />,
    );
    try {
      expect(
        await screen.findByRole("region", { name: "workspace.computers" }),
      ).toBeInTheDocument();
      expect(
        await screen.findByRole("region", { name: "workspace.controllers" }),
      ).toBeInTheDocument();
      fireEvent.click(
        within(rail).getByRole("button", { name: /Windows host/ }),
      );
      const details = screen.getByRole("region", { name: "Windows host" });
      expect(details).toHaveFocus();
      expect(api.request).not.toHaveBeenCalled();
      fireEvent.click(
        within(details).getByRole("button", { name: "account.connect" }),
      );
      await waitFor(() =>
        expect(api.request).toHaveBeenCalledWith(host.deviceId),
      );
      fireEvent.click(
        within(details).getByRole("button", { name: "workspace.allDevices" }),
      );
      expect(
        screen.getByRole("region", { name: "workspace.computers" }),
      ).toBeInTheDocument();
    } finally {
      view.unmount();
      rail.remove();
    }
  });

  it("loads signed-in devices automatically and targets only available desktops", async () => {
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [
        viewer,
        host,
        device("Offline host", false),
        { ...device("Android tablet"), kind: "phone" },
      ],
      requests: [],
    });
    api.request.mockResolvedValue(incoming);
    api.finish.mockResolvedValue(undefined);
    const onConnect = vi.fn();
    const view = render(<AccountAssistanceRoster onConnect={onConnect} />);
    await screen.findByText(/account.localDevice/);
    expect(api.presence).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: "account.enable" }),
    ).not.toBeInTheDocument();
    const connectButtons = await screen.findAllByRole("button", {
      name: "account.connect",
    });
    expect(connectButtons).toHaveLength(2);
    expect(connectButtons[1]).toBeDisabled();
    const tablet = screen.getByText("Android tablet").closest("li")!;
    expect(within(tablet).getByText(/account.controller/)).toBeInTheDocument();
    expect(within(tablet).queryByRole("button")).not.toBeInTheDocument();
    fireEvent.click(connectButtons[0]);
    await screen.findByText("account.outgoing");
    expect(api.request).toHaveBeenCalledWith(host.deviceId);
    expect(onConnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "account.cancel" }));
    await waitFor(() =>
      expect(screen.queryByText("account.outgoing")).not.toBeInTheDocument(),
    );
    expect(api.finish).toHaveBeenCalledWith(incoming.requestId);
    view.unmount();
    expect(api.offline).not.toHaveBeenCalled();
  });

  it("automatically opens the viewer grant for an outgoing connection started here", async () => {
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [host],
      requests: [],
    });
    api.request.mockResolvedValue(incoming);
    const onConnect = vi.fn();
    render(<AccountAssistanceRoster onConnect={onConnect} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "account.connect" }),
    );
    await screen.findByText("account.outgoing");
    expect(onConnect).not.toHaveBeenCalled();
    const viewerConnection = { ...connection, role: "viewer" };
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [host],
      requests: [
        { ...incoming, status: "approved", connection: viewerConnection },
      ],
    });
    act(() =>
      api.events.get("remote-assistance-incoming-changed")?.({
        payload: undefined,
      }),
    );
    await waitFor(() =>
      expect(onConnect).toHaveBeenCalledWith(
        incoming.requestId,
        viewerConnection,
        host.deviceName,
      ),
    );
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("does not surface any consent UI or start a session for incoming requests", async () => {
    api.presence.mockResolvedValue({
      device: host,
      devices: [viewer],
      requests: [
        incoming,
        {
          ...incoming,
          requestId: "approved-inbound",
          status: "approved",
          connection,
        },
      ],
    });
    const onConnect = vi.fn();
    render(<AccountAssistanceRoster onConnect={onConnect} />);
    await screen.findByText(viewer.deviceName);
    for (const name of [
      "join",
      "account.approve",
      "account.decline",
      "account.cancel",
    ])
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    expect(screen.queryByText("account.incoming")).not.toBeInTheDocument();
    expect(onConnect).not.toHaveBeenCalled();
  });

  it("shows direct control unavailable when the remote host rejects without opening a session", async () => {
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [host],
      requests: [],
    });
    api.request.mockResolvedValue({ ...incoming, status: "rejected" });
    const onConnect = vi.fn();
    render(<AccountAssistanceRoster onConnect={onConnect} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "account.connect" }),
    );
    expect(
      await screen.findByText("account.directUnavailable"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "join" }),
    ).not.toBeInTheDocument();
    expect(onConnect).not.toHaveBeenCalled();
  });

  it("ignores a late viewer grant after the account panel is closed", async () => {
    let respond: (
      result: AssistanceDirectory["requests"][number],
    ) => void = () => {};
    api.presence.mockResolvedValue({
      device: viewer,
      devices: [host],
      requests: [],
    });
    api.request.mockReturnValue(
      new Promise((resolve) => {
        respond = resolve;
      }),
    );
    const onConnect = vi.fn();
    const view = render(<AccountAssistanceRoster onConnect={onConnect} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "account.connect" }),
    );
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    view.unmount();
    respond({
      ...incoming,
      status: "approved",
      connection: { ...connection, role: "viewer" },
    });
    await Promise.resolve();
    expect(api.offline).not.toHaveBeenCalled();
    expect(onConnect).not.toHaveBeenCalled();
  });
});
