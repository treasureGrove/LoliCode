import { invoke } from "@tauri-apps/api/core";
import type { Role } from "./protocol";

export interface AssistanceDevice {
  deviceId: string;
  deviceName: string;
  kind: "desktop" | "phone";
  online: boolean;
  lastSeenAt: number;
}

export interface AccountAssistanceConnection {
  room: string;
  role: Role;
  ticket: string;
  server: string;
  invite: string;
}

export interface AssistanceRequest {
  requestId: string;
  host: AssistanceDevice;
  viewer: AssistanceDevice;
  status: "pending" | "approved" | "rejected";
  expiresAt: number;
  connection?: AccountAssistanceConnection;
}

export interface AssistanceDirectory {
  device: AssistanceDevice;
  devices: AssistanceDevice[];
  requests: AssistanceRequest[];
}

export interface IncomingAssistanceRequest {
  requestId: string;
  deviceName: string;
}

export interface UnattendedAssistanceSetting {
  enabled: boolean;
  available: boolean;
  accountLoginEnabled?: boolean;
  accountLoginAvailable?: boolean;
  accountLoginConfigured?: boolean;
  requiresDeviceAuthorization?: boolean;
  authorizedDeviceId?: string | null;
  authorizedDeviceIds?: string[];
}

export const assistanceAccountApi = {
  presence: () =>
    invoke<AssistanceDirectory>("remote_assistance_account_presence"),
  incoming: () =>
    invoke<IncomingAssistanceRequest[]>("remote_assistance_account_incoming"),
  unattended: () =>
    invoke<UnattendedAssistanceSetting>("remote_assistance_account_unattended"),
  setUnattended: (enabled: boolean) =>
    invoke<UnattendedAssistanceSetting>(
      "remote_assistance_account_set_unattended",
      { enabled },
    ),
  setAccountLogin: (enabled: boolean) =>
    invoke<UnattendedAssistanceSetting>(
      "remote_assistance_account_set_account_login",
      { enabled },
    ),
  authorizeElevatedDevice: (deviceId: string) =>
    invoke<UnattendedAssistanceSetting>(
      "remote_assistance_account_authorize_elevated_device",
      { deviceId },
    ),
  revokeElevatedDevice: (deviceId?: string) =>
    invoke<UnattendedAssistanceSetting>(
      "remote_assistance_account_revoke_elevated_device",
      deviceId ? { deviceId } : {},
    ),
  acceptUnattended: (requestId: string) =>
    invoke<AssistanceRequest>("remote_assistance_account_accept_unattended", {
      requestId,
    }),
  rejectUnattended: (requestId: string) =>
    invoke<void>("remote_assistance_account_reject_unattended", { requestId }),
  request: (hostDeviceId: string) =>
    invoke<AssistanceRequest>("remote_assistance_account_request", {
      hostDeviceId,
    }),
  finish: (requestId: string) =>
    invoke<void>("remote_assistance_account_finish", { requestId }),
};
