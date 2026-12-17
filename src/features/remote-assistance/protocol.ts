import { z } from "zod";

export type Role = "host" | "viewer";
export const otherRole = (role: Role): Role =>
  role === "host" ? "viewer" : "host";

const loopback = new Set(["localhost", "127.0.0.1"]);
const bytesToHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const toBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const fromBase64 = (value: string) =>
  Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (byte) => byte.charCodeAt(0),
  );

export function normalizeSignalUrl(input: string) {
  const url = new URL(input.trim());
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  if (
    (url.protocol !== "wss:" &&
      !(url.protocol === "ws:" && loopback.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw new Error("invalidServer");
  if (url.pathname === "/") url.pathname = "/signal";
  return url.href;
}

export function newInvite() {
  return `lcra1.${toBase64(crypto.getRandomValues(new Uint8Array(32)))}`;
}

export async function inviteKeys(invite: string) {
  const match = /^lcra1\.([A-Za-z0-9_-]{43})$/.exec(invite.trim());
  if (!match) throw new Error("invalidInvite");
  const secret = fromBase64(match[1]);
  if (secret.length !== 32 || toBase64(secret) !== match[1])
    throw new Error("invalidInvite");
  const encoder = new TextEncoder();
  const label = (value: string) =>
    encoder.encode(`lolicode-remote-assistance-v1/${value}`);
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  const hkdf = (name: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: label("invite"),
    info: label(name),
  });
  const [room, host, viewer] = await Promise.all([
    crypto.subtle.deriveBits(hkdf("room"), material, 256),
    crypto.subtle.deriveKey(
      hkdf("host"),
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      hkdf("viewer"),
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);
  return { room: bytesToHex(new Uint8Array(room)), host, viewer };
}

type InviteKeys = Awaited<ReturnType<typeof inviteKeys>>;
const retryEpoch = z.union([z.literal(0), z.literal(1)]);
const epoch = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type SignalEpoch = z.infer<typeof epoch>;
const description = z.object({
  type: z.enum(["offer", "answer"]),
  sdp: z.string().min(1).max(18_000),
});
const candidate = z.object({
  candidate: z.string().max(2048),
  sdpMid: z.string().max(64).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(8).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
});
const signal = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), mediaV1: z.literal(true).optional() }),
  z.object({ type: z.literal("retry"), epoch: retryEpoch }),
  z.object({ type: z.literal("description"), epoch, description }),
  z.object({ type: z.literal("candidate"), epoch, candidate }),
]);
export type Signal = z.infer<typeof signal>;

const iceServer = z.object({
  urls: z.union([z.string(), z.array(z.string()).min(1).max(12)]),
  username: z.string().optional(),
  credential: z.string().optional(),
});

export const turnTiersProtocol = "lolicode-turn-tiers-v1";
const turnUrl = z
  .string()
  .max(255)
  .refine((url) => {
    const parts =
      /^turns?:(\[[\da-fA-F:]+\]|[\w.-]+)(?::(\d{1,5}))?(?:\?transport=(?:udp|tcp))?$/.exec(
        url,
      );
    if (!parts || Number(parts[2] ?? 1) < 1 || Number(parts[2] ?? 1) > 65535)
      return false;
    try {
      // The URL parser validates the IPv6 literal, which the TURN syntax regex leaves broad.
      if (parts[1].startsWith("[")) new URL(`http://${parts[1]}`);
      return true;
    } catch {
      return false;
    }
  });
const tierServer = z.strictObject({
  urls: z.array(turnUrl).min(1).max(8),
  username: z.string().regex(/^[!-~]{1,256}$/),
  credential: z.string().regex(/^[!-~]{1,256}$/),
});
const turnTiers = z.tuple([tierServer, tierServer]).refine((tiers) => {
  const urls = tiers.flatMap((tier) => tier.urls);
  return new Set(urls).size === urls.length;
});
export type TurnTiers = z.infer<typeof turnTiers>;

export const serverMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("joined"),
    iceServers: z.array(iceServer).max(12),
    ttlMs: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("peer-ready"),
    ttlMs: z.number().int().nonnegative(),
    turnTiers: turnTiers.optional(),
  }),
  z.object({ type: z.literal("error"), code: z.string().max(64) }),
  z.object({
    type: z.literal("signal"),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    data: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .max(28_000),
  }),
]);

export function signalCrypto(keys: InviteKeys, role: Role) {
  let sent = 0;
  let received = 0;
  const aad = (direction: Role, sequence: number) =>
    new TextEncoder().encode(`${keys.room}/${direction}/${sequence}`);
  return {
    async seal(message: Signal) {
      const payload = new TextEncoder().encode(
        JSON.stringify(signal.parse(message)),
      );
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce, additionalData: aad(role, ++sent) },
        keys[role],
        payload,
      );
      return {
        type: "signal",
        nonce: toBase64(nonce),
        data: toBase64(new Uint8Array(data)),
      };
    },
    async open(message: { nonce: string; data: string }) {
      const peer = otherRole(role);
      const plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: fromBase64(message.nonce),
          additionalData: aad(peer, received + 1),
        },
        keys[peer],
        fromBase64(message.data),
      );
      const decoded = signal.parse(JSON.parse(new TextDecoder().decode(plain)));
      received += 1;
      return decoded;
    },
  };
}

const coordinate = z.number().min(0).max(1);
const point = { x: coordinate, y: coordinate };
export const extendedInputCapabilities = "input-capabilities:drag,text";
export const inputControlRequest = "input-request";

export const maxDisplayMessageLength = 2_048;
const displayId = z.string().regex(/^(?:[1-9]|[12][0-9]|3[0-2]|all)$/);
const displayDimension = z.number().int().min(1).max(65_536);
const displays = z
  .array(
    z
      .object({
        id: displayId,
        width: displayDimension,
        height: displayDimension,
      })
      .strict(),
  )
  .min(1)
  .max(33)
  .refine(
    (entries) => new Set(entries.map(({ id }) => id)).size === entries.length,
  );
const displaySelection = { displays, selected: displayId };
const hasSelectedDisplay = (selection: {
  displays: { id: string }[];
  selected: string;
}) => selection.displays.some(({ id }) => id === selection.selected);
export const remoteDisplaySelection = z
  .object(displaySelection)
  .refine(hasSelectedDisplay);
export type RemoteDisplaySelection = z.infer<typeof remoteDisplaySelection>;
export const displayControlMessage = z.union([
  z.object({ type: z.literal("display-select"), id: displayId }).strict(),
  z
    .object({
      type: z.literal("display-list"),
      ...displaySelection,
      failed: z.literal(true).optional(),
    })
    .strict()
    .refine(hasSelectedDisplay),
]);
export type DisplayControlMessage = z.infer<typeof displayControlMessage>;

export const legacyStreamQualityModes = ["auto", "2m", "4m", "8m"] as const;
export const streamQualityMode = z.enum([
  "auto",
  "1m",
  "2m",
  "4m",
  "8m",
  "12m",
  "20m",
  "30m",
]);
export type StreamQualityMode = z.infer<typeof streamQualityMode>;

const streamFormatFields = {
  resolution: z.enum(["720p", "1080p", "original"]),
  fps: z.union([z.literal(20), z.literal(30), z.literal(60), z.literal(144)]),
};
export const streamFormat = z.object(streamFormatFields).strict();
export type StreamFormat = z.infer<typeof streamFormat>;
const streamOptions = z
  .object({
    type: z.literal("stream-options"),
    bitrates: z.array(streamQualityMode).min(1).max(8),
    formats: z.array(streamFormat).max(12),
    current: z
      .object({
        ...streamFormatFields,
        width: z.number().int().min(1).max(32768),
        height: z.number().int().min(1).max(32768),
      })
      .strict()
      .nullable(),
    accepted: z.boolean(),
  })
  .strict()
  .refine(
    ({ bitrates, formats, current }) =>
      new Set(bitrates).size === bitrates.length &&
      new Set(formats.map(({ resolution, fps }) => `${resolution}:${fps}`))
        .size === formats.length &&
      (current === null
        ? formats.length === 0
        : formats.some((format) => sameStreamFormat(format, current))),
  );
export type StreamOptions = z.infer<typeof streamOptions>;

export const streamFormatFrame = z.union([
  streamOptions,
  z
    .object({ type: z.literal("stream-format-request"), format: streamFormat })
    .strict(),
]);

export const cursorModeFrame = z
  .object({
    type: z.literal("cursor-mode"),
    mode: z.enum(["local", "video"]),
  })
  .strict();

export function sameStreamFormat(left: StreamFormat, right: StreamFormat) {
  return left.resolution === right.resolution && left.fps === right.fps;
}

export const streamStatsLimits = {
  rttMs: 60_000,
  bitrateKbps: 1_000_000,
  lossPermille: 1_000,
  jitterMs: 60_000,
  fps: 240,
} as const;
const metric = (limit: number) => z.number().int().min(0).max(limit).nullable();
const streamStatsFrame = z
  .object({
    type: z.literal("stream-stats"),
    rttMs: metric(streamStatsLimits.rttMs),
    bitrateKbps: metric(streamStatsLimits.bitrateKbps),
    lossPermille: metric(streamStatsLimits.lossPermille),
    jitterMs: metric(streamStatsLimits.jitterMs),
    fps: metric(streamStatsLimits.fps),
  })
  .strict();
export type StreamStats = Omit<z.infer<typeof streamStatsFrame>, "type">;

export const streamControlMessage = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("stream-quality-request"),
      mode: streamQualityMode,
    })
    .strict(),
  z
    .object({
      type: z.literal("stream-quality"),
      mode: streamQualityMode,
      accepted: z.boolean(),
    })
    .strict(),
  streamStatsFrame,
]);
export type StreamControlMessage = z.infer<typeof streamControlMessage>;

const remoteText = z
  .string()
  .min(1)
  .max(64)
  .refine((text) => {
    for (const character of text) {
      const code = character.codePointAt(0)!;
      if (
        code <= 0x1f ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029 ||
        (code >= 0xd800 && code <= 0xdfff)
      )
        return false;
    }
    return true;
  });

export const remoteInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), ...point }),
  z.object({
    type: z.literal("click"),
    ...point,
    button: z.enum(["left", "right", "middle"]),
  }),
  z
    .object({
      type: z.literal("drag"),
      ...point,
      toX: coordinate,
      toY: coordinate,
    })
    .strict(),
  z.object({ type: z.literal("text"), text: remoteText }).strict(),
  z.object({
    type: z.literal("wheel"),
    ...point,
    steps: z.number().int().min(-3).max(3),
  }),
  z.object({
    type: z.literal("key"),
    code: z
      .string()
      .regex(
        /^(?:Key[A-Z]|Digit[0-9]|Numpad[0-9]|Arrow(?:Up|Right|Down|Left)|Backspace|Delete|End|Enter|Escape|Home|PageDown|PageUp|Space|Tab|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash)$/,
      ),
    shift: z.boolean(),
  }),
]);
export type RemoteInput = z.infer<typeof remoteInput>;
