import type { IncomingAssistanceRequest } from "./accountApi";

export const assistanceHostWindow = "remote-assistance-host";
export const assistanceHostStatus = "remote-assistance-host-status";
export const assistanceHostSync = "remote-assistance-host-sync";
export const assistanceHostStop = "remote-assistance-host-stop";

export interface AssistanceHostStatus {
  ready: boolean;
  session?: IncomingAssistanceRequest;
}

export interface AssistanceHostStop {
  requestId?: string;
}
