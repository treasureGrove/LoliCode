import { startDesktopAudio, type DesktopAudio } from "./desktopAudio";
import {
  MediaTransfer,
  hostTransferIO,
  viewerTransferIO,
  type TransferState,
} from "./mediaTransfer";

export interface SessionMediaState {
  transferAvailable?: boolean;
  transfer?: TransferState | null;
  audio?: "off" | "pending" | "on" | "error" | null;
}

const audioCapability = "audio-capability-v1";

export class SessionMedia {
  private grant?: string;
  private token?: string;
  private channel?: RTCDataChannel;
  private sender?: RTCRtpSender;
  private receiver?: MediaStreamTrack;
  private sound?: DesktopAudio;
  private operation?: object;
  private status: SessionMediaState["audio"] = null;
  private timeout?: ReturnType<typeof setTimeout>;
  transfer?: MediaTransfer;

  constructor(
    private host: boolean,
    private send: (message: string) => boolean,
    private update: (state: SessionMediaState) => void,
  ) {}

  setSender(sender: RTCRtpSender) {
    this.sender = sender;
  }
  setReceiver(track: MediaStreamTrack) {
    this.receiver = track;
    track.enabled = this.status === "on";
  }

  attach(channel: RTCDataChannel) {
    if (this.channel) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.onopen = () => this.activateTransfer();
    channel.onclose = () => {
      if (this.channel !== channel) return;
      this.transfer?.dispose();
      this.transfer = undefined;
      this.channel = undefined;
      this.update({ transferAvailable: false, transfer: null });
    };
    this.activateTransfer();
  }

  authorize(grant: string, token?: string) {
    this.grant = grant;
    this.token = token;
    this.activateTransfer();
    if (this.host && this.sender && token) {
      this.send(audioCapability);
      this.setStatus("off");
    }
  }

  private activateTransfer() {
    if (
      this.transfer ||
      this.channel?.readyState !== "open" ||
      !this.grant ||
      (this.host && !this.token)
    )
      return;
    this.transfer = new MediaTransfer(
      this.channel,
      this.grant,
      this.host,
      this.host ? hostTransferIO(this.token!) : viewerTransferIO,
      (transfer) => this.update({ transfer }),
    );
    this.update({ transferAvailable: true });
  }

  private setStatus(audio: SessionMediaState["audio"]) {
    clearTimeout(this.timeout);
    this.status = audio;
    if (this.receiver) this.receiver.enabled = audio === "on";
    this.update({ audio });
  }

  setAudio(enabled: boolean) {
    if (!this.grant || !this.status) return;
    if (!enabled) {
      this.stopAudio("off");
      this.reply("off");
    } else if (
      !this.host &&
      this.status !== "pending" &&
      this.status !== "on"
    ) {
      if (!this.reply("on")) return this.setStatus("error");
      this.setStatus("pending");
      this.timeout = setTimeout(() => {
        this.reply("off");
        this.setStatus("error");
      }, 10000);
    }
  }

  private reply(value: string) {
    return !!this.grant && this.send("audio-v1:" + this.grant + ":" + value);
  }

  handle(message: string) {
    if (!this.grant) return false;
    if (!this.host && message === audioCapability) {
      if (!this.status) this.setStatus("off");
      return true;
    }
    const prefix = "audio-v1:" + this.grant + ":";
    if (!message.startsWith(prefix)) return false;
    const value = message.slice(prefix.length);
    if (this.host) {
      if (value === "on" && this.sender && this.token && !this.operation)
        void this.startAudio(this.sender, this.token);
      else if (value === "off") {
        this.stopAudio("off");
        this.reply("off");
      }
    } else if (value === "on") {
      if (this.status === "pending") this.setStatus("on");
      else if (this.status !== "on") this.reply("off");
    } else if (value === "off" || value === "error") this.setStatus(value);
    return true;
  }

  private async startAudio(sender: RTCRtpSender, token: string) {
    const op = {};
    this.operation = op;
    this.setStatus("pending");
    const fail = () => {
      if (this.operation !== op) return;
      this.stopAudio("error");
      this.reply("error");
    };
    try {
      const audio = await startDesktopAudio(token, fail);
      if (this.operation !== op) return audio.stop();
      this.sound = audio;
      await sender.replaceTrack(audio.track);
      if (this.operation !== op) return;
      if (!this.reply("on")) return fail();
      this.setStatus("on");
    } catch {
      fail();
    }
  }

  private stopAudio(audio: SessionMediaState["audio"]) {
    this.operation = undefined;
    if (this.sound) {
      this.sound.stop();
      this.sound = undefined;
      void this.sender?.replaceTrack(null).catch(() => {});
    }
    this.setStatus(audio);
  }

  revoke() {
    if (!this.grant) return;
    this.grant = undefined;
    this.token = undefined;
    this.transfer?.dispose();
    this.transfer = undefined;
    this.stopAudio(null);
    this.update({ transferAvailable: false, transfer: null });
  }

  close() {
    this.revoke();
    const previous = this.channel;
    this.channel = undefined;
    previous?.close();
    this.sender = undefined;
    this.receiver = undefined;
  }
}
