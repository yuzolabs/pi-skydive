import type { Static } from "typebox";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const PROTOCOL_VERSION = 4;

const Id = Type.String({ minLength: 1 });
const Generation = Type.Integer({ minimum: 0 });

export const StopReasonSchema = Type.Union([
  Type.Literal("speech_started"),
  Type.Literal("physical_takeover"),
  Type.Literal("emergency_stop"),
  Type.Literal("transport_closed"),
]);
export type StopReason = Static<typeof StopReasonSchema>;

export const HelloSchema = Type.Object({
  type: Type.Literal("hello"),
  protocol_version: Type.Integer({ minimum: 1 }),
  extension_version: Type.String({ minLength: 1 }),
  session_id: Id,
});
export type HelloMessage = Static<typeof HelloSchema>;

export const HelloAckSchema = Type.Object({
  type: Type.Literal("hello_ack"),
  protocol_version: Type.Integer({ minimum: 1 }),
  extension_protocol_version: Type.Integer({ minimum: 1 }),
  native_version: Type.String({ minLength: 1 }),
});
export type HelloAckMessage = Static<typeof HelloAckSchema>;

export const CommandKindSchema = Type.Union([
  Type.Literal("ping"),
  Type.Literal("list_windows"),
  Type.Literal("observe"),
  Type.Literal("show_hud"),
  Type.Literal("clear_hud"),
  Type.Literal("desktop_act"),
  Type.Literal("emergency_stop"),
  Type.Literal("interrupt"),
  Type.Literal("resume"),
  Type.Literal("audio_devices"),
  Type.Literal("voice_start"),
  Type.Literal("voice_stop"),
  Type.Literal("voice_status"),
  Type.Literal("speech_configure"),
  Type.Literal("speech_status"),
  Type.Literal("speak"),
  Type.Literal("cancel_speech"),
  Type.Literal("shutdown"),
]);
export type CommandKind = Static<typeof CommandKindSchema>;

export const CommandParamsSchema = Type.Record(Type.String(), Type.Unknown());
export type CommandParams = Static<typeof CommandParamsSchema>;

export const CommandRequestSchema = Type.Object({
  type: Type.Literal("command"),
  command_id: Id,
  session_id: Id,
  target_id: Id,
  target_version: Generation,
  observation_id: Id,
  permission_generation: Generation,
  interrupt_generation: Generation,
  kind: CommandKindSchema,
  params: Type.Optional(CommandParamsSchema),
});
export type CommandRequest = Static<typeof CommandRequestSchema>;

export const ResponseStatusSchema = Type.Union([Type.Literal("ok"), Type.Literal("error")]);
export type ResponseStatus = Static<typeof ResponseStatusSchema>;

export const CommandResponseSchema = Type.Object({
  type: Type.Literal("response"),
  command_id: Type.String(),
  status: ResponseStatusSchema,
  error_code: Type.Optional(Type.String({ minLength: 1 })),
  error_message: Type.Optional(Type.String()),
  data: Type.Optional(Type.Unknown()),
});
export type CommandResponse = Static<typeof CommandResponseSchema>;

export const RectSchema = Type.Object({
  x: Type.Integer(),
  y: Type.Integer(),
  width: Type.Integer(),
  height: Type.Integer(),
});
export type Rect = Static<typeof RectSchema>;

export const WindowInfoSchema = Type.Object({
  target_id: Id,
  hwnd: Type.Integer(),
  pid: Type.Integer(),
  title: Type.String(),
  bounds: RectSchema,
  logical_bounds: RectSchema,
  dpi: Type.Integer(),
  scale_percent: Type.Integer(),
  visible: Type.Boolean(),
  minimized: Type.Boolean(),
});
export type WindowInfo = Static<typeof WindowInfoSchema>;

export const DisplayInfoSchema = Type.Object({
  id: Id,
  bounds: RectSchema,
  work_area: RectSchema,
  dpi: Type.Integer(),
  scale_percent: Type.Integer(),
});
export type DisplayInfo = Static<typeof DisplayInfoSchema>;

export const ListWindowsDataSchema = Type.Object({
  windows: Type.Array(WindowInfoSchema),
  displays: Type.Array(DisplayInfoSchema),
});
export type ListWindowsData = Static<typeof ListWindowsDataSchema>;

export const UiElementSchema = Type.Object({
  element_id: Id,
  role: Type.String(),
  name: Type.String(),
  value: Type.Optional(Type.String()),
  bounds: RectSchema,
  enabled: Type.Boolean(),
  actionable: Type.Boolean(),
  automation_id: Type.Optional(Type.String()),
  class_name: Type.Optional(Type.String()),
});
export type UiElement = Static<typeof UiElementSchema>;

export const ObservationImageSchema = Type.Object({
  width: Type.Integer(),
  height: Type.Integer(),
  format: Type.String(),
  byte_length: Type.Integer(),
  data_base64: Type.Optional(Type.String()),
});
export type ObservationImage = Static<typeof ObservationImageSchema>;

export const ObservationDataSchema = Type.Object({
  observation_id: Id,
  target_id: Id,
  target_version: Type.Integer(),
  captured_at_ms: Type.Integer(),
  uia_source: Type.String(),
  uia_error: Type.Optional(Type.String()),
  window: WindowInfoSchema,
  elements: Type.Array(UiElementSchema),
  image: Type.Optional(ObservationImageSchema),
});
export type ObservationData = Static<typeof ObservationDataSchema>;

export const StopEventSchema = Type.Object({
  type: Type.Literal("stop"),
  reason: StopReasonSchema,
  session_id: Id,
  interrupt_generation: Generation,
});
export type StopEvent = Static<typeof StopEventSchema>;

export const ProtocolErrorSchema = Type.Object({
  type: Type.Literal("protocol_error"),
  code: Type.String({ minLength: 1 }),
  message: Type.String(),
});
export type ProtocolError = Static<typeof ProtocolErrorSchema>;

export const AudioDeviceSchema = Type.Object({
  id: Id,
  name: Type.String(),
  is_default: Type.Boolean(),
});
export type AudioDevice = Static<typeof AudioDeviceSchema>;

export const AudioDevicesDataSchema = Type.Object({
  inputs: Type.Array(AudioDeviceSchema),
});
export type AudioDevicesData = Static<typeof AudioDevicesDataSchema>;

export const VoiceStatusDataSchema = Type.Object({
  active: Type.Boolean(),
  device_id: Type.Optional(Id),
  device_name: Type.Optional(Type.String()),
  speaking: Type.Boolean(),
  aec_active: Type.Optional(Type.Boolean()),
  barge_in: Type.Optional(Type.Boolean()),
});
export type VoiceStatusData = Static<typeof VoiceStatusDataSchema>;

export const SpeechStartedEventSchema = Type.Object({
  type: Type.Literal("speech_started"),
  session_id: Id,
  utterance_id: Type.Integer({ minimum: 0 }),
});
export type SpeechStartedEvent = Static<typeof SpeechStartedEventSchema>;

export const SpeechFinalEventSchema = Type.Object({
  type: Type.Literal("speech_final"),
  session_id: Id,
  utterance_id: Type.Integer({ minimum: 0 }),
  text: Type.Optional(Type.String()),
  language: Type.Optional(Type.String()),
});
export type SpeechFinalEvent = Static<typeof SpeechFinalEventSchema>;

export const SpeechStatusDataSchema = Type.Object({
  recognition_ready: Type.Boolean(),
  synthesis_ready: Type.Boolean(),
  output_language: Type.String({ minLength: 1 }),
  playback_active: Type.Boolean(),
});
export type SpeechStatusData = Static<typeof SpeechStatusDataSchema>;

export const SpeakDataSchema = Type.Object({
  playback_id: Type.Integer({ minimum: 0 }),
});
export type SpeakData = Static<typeof SpeakDataSchema>;

const PlaybackEventBase = {
  session_id: Id,
  playback_id: Type.Integer({ minimum: 0 }),
};

export const PlaybackStartedEventSchema = Type.Object({
  type: Type.Literal("playback_started"),
  ...PlaybackEventBase,
});
export type PlaybackStartedEvent = Static<typeof PlaybackStartedEventSchema>;

export const PlaybackFinishedEventSchema = Type.Object({
  type: Type.Literal("playback_finished"),
  ...PlaybackEventBase,
});
export type PlaybackFinishedEvent = Static<typeof PlaybackFinishedEventSchema>;

export const PlaybackCancelledEventSchema = Type.Object({
  type: Type.Literal("playback_cancelled"),
  ...PlaybackEventBase,
});
export type PlaybackCancelledEvent = Static<typeof PlaybackCancelledEventSchema>;

export const PlaybackErrorEventSchema = Type.Object({
  type: Type.Literal("playback_error"),
  ...PlaybackEventBase,
  message: Type.String(),
});
export type PlaybackErrorEvent = Static<typeof PlaybackErrorEventSchema>;

export const AudioErrorEventSchema = Type.Object({
  type: Type.Literal("audio_error"),
  session_id: Id,
  code: Type.String({ minLength: 1 }),
  message: Type.String(),
});
export type AudioErrorEvent = Static<typeof AudioErrorEventSchema>;

export const ClientMessageSchema = Type.Union([HelloSchema, CommandRequestSchema]);
export type ClientMessage = Static<typeof ClientMessageSchema>;

export const NativeMessageSchema = Type.Union([
  HelloAckSchema,
  CommandResponseSchema,
  StopEventSchema,
  ProtocolErrorSchema,
  SpeechStartedEventSchema,
  SpeechFinalEventSchema,
  AudioErrorEventSchema,
  PlaybackStartedEventSchema,
  PlaybackFinishedEventSchema,
  PlaybackCancelledEventSchema,
  PlaybackErrorEventSchema,
]);
export type NativeMessage = Static<typeof NativeMessageSchema>;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseJsonLine(line: string): ParseResult<unknown> {
  try {
    return { ok: true, value: JSON.parse(line) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `invalid JSON: ${message}` };
  }
}

export function parseClientMessage(value: unknown): ParseResult<ClientMessage> {
  if (!Value.Check(ClientMessageSchema, value)) {
    return { ok: false, error: "message does not match the client protocol schema" };
  }
  return { ok: true, value };
}

export function parseNativeMessage(value: unknown): ParseResult<NativeMessage> {
  if (!Value.Check(NativeMessageSchema, value)) {
    return { ok: false, error: "message does not match the native protocol schema" };
  }
  return { ok: true, value };
}

export function parseListWindowsData(value: unknown): ParseResult<ListWindowsData> {
  if (!Value.Check(ListWindowsDataSchema, value)) {
    return { ok: false, error: "response data does not match the list_windows schema" };
  }
  return { ok: true, value };
}

export function parseObservationData(value: unknown): ParseResult<ObservationData> {
  if (!Value.Check(ObservationDataSchema, value)) {
    return { ok: false, error: "response data does not match the observe schema" };
  }
  return { ok: true, value };
}

export const InterruptDataSchema = Type.Object({
  interrupt_generation: Generation,
});
export type InterruptData = Static<typeof InterruptDataSchema>;

export type CommandDataResult =
  | { kind: "list_windows"; data: ListWindowsData }
  | { kind: "observe"; data: ObservationData }
  | { kind: "interrupt"; data: InterruptData }
  | { kind: "audio_devices"; data: AudioDevicesData }
  | { kind: "voice_start"; data: VoiceStatusData }
  | { kind: "voice_stop"; data: VoiceStatusData }
  | { kind: "voice_status"; data: VoiceStatusData }
  | { kind: "speech_configure"; data: SpeechStatusData }
  | { kind: "speech_status"; data: SpeechStatusData }
  | { kind: "speak"; data: SpeakData }
  | {
      kind:
        | "ping"
        | "show_hud"
        | "clear_hud"
        | "desktop_act"
        | "emergency_stop"
        | "resume"
        | "cancel_speech"
        | "shutdown";
    };

export function parseCommandData(
  kind: CommandKind,
  value: unknown,
): ParseResult<CommandDataResult> {
  switch (kind) {
    case "list_windows": {
      const parsed = parseListWindowsData(value);
      return parsed.ok ? { ok: true, value: { kind, data: parsed.value } } : parsed;
    }
    case "observe": {
      const parsed = parseObservationData(value);
      return parsed.ok ? { ok: true, value: { kind, data: parsed.value } } : parsed;
    }
    case "interrupt": {
      if (!Value.Check(InterruptDataSchema, value)) {
        return { ok: false, error: "response data does not match the interrupt schema" };
      }
      return { ok: true, value: { kind, data: value } };
    }
    case "audio_devices": {
      if (!Value.Check(AudioDevicesDataSchema, value)) {
        return { ok: false, error: "response data does not match the audio_devices schema" };
      }
      return { ok: true, value: { kind, data: value } };
    }
    case "voice_start":
    case "voice_stop":
    case "voice_status": {
      if (!Value.Check(VoiceStatusDataSchema, value)) {
        return { ok: false, error: "response data does not match the voice status schema" };
      }
      return { ok: true, value: { kind, data: value } };
    }
    case "speech_configure":
    case "speech_status": {
      if (!Value.Check(SpeechStatusDataSchema, value)) {
        return { ok: false, error: "response data does not match the speech status schema" };
      }
      return { ok: true, value: { kind, data: value } };
    }
    case "speak": {
      if (!Value.Check(SpeakDataSchema, value)) {
        return { ok: false, error: "response data does not match the speak schema" };
      }
      return { ok: true, value: { kind, data: value } };
    }
    case "ping":
    case "show_hud":
    case "clear_hud":
    case "desktop_act":
    case "emergency_stop":
    case "resume":
    case "cancel_speech":
    case "shutdown":
      return { ok: true, value: { kind } };
    default: {
      const exhaustive: never = kind;
      return { ok: false, error: `unsupported command kind: ${String(exhaustive)}` };
    }
  }
}
