import type { Static } from "typebox";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const PROTOCOL_VERSION = 1;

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
  Type.Literal("observe"),
  Type.Literal("mock_stop"),
  Type.Literal("shutdown"),
]);
export type CommandKind = Static<typeof CommandKindSchema>;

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
});
export type CommandResponse = Static<typeof CommandResponseSchema>;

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

export const ClientMessageSchema = Type.Union([HelloSchema, CommandRequestSchema]);
export type ClientMessage = Static<typeof ClientMessageSchema>;

export const NativeMessageSchema = Type.Union([
  HelloAckSchema,
  CommandResponseSchema,
  StopEventSchema,
  ProtocolErrorSchema,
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
