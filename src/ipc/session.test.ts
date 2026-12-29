import { describe, expect, test } from "bun:test";
import { encodeLine } from "./ndjson";
import { PROTOCOL_VERSION } from "./protocol";
import { IpcError, IpcSession } from "./session";
import { InMemoryTransport } from "./transport";

interface MockPeer {
  transport: InMemoryTransport;
  received: Array<Record<string, unknown>>;
  respond(line: Record<string, unknown>): void;
  close(reason: string): void;
  onCommand?: (message: Record<string, unknown>) => boolean | undefined;
}

function createPeer(
  options: { protocolVersion?: number; extensionProtocolVersion?: number } = {},
): MockPeer {
  const peer: MockPeer = {
    received: [],
    transport: null as unknown as InMemoryTransport,
    respond(line) {
      peer.transport.receive(encodeLine(line));
    },
    close(reason) {
      peer.transport.simulateClose(reason);
    },
  };
  peer.transport = new InMemoryTransport((line, reply) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    peer.received.push(message);
    if (message.type === "hello") {
      reply(
        encodeLine({
          type: "hello_ack",
          protocol_version: options.protocolVersion ?? PROTOCOL_VERSION,
          extension_protocol_version: options.extensionProtocolVersion ?? PROTOCOL_VERSION,
          native_version: "0.1.0",
        }),
      );
      return;
    }
    if (message.type === "command") {
      const handled = peer.onCommand?.(message);
      if (handled !== true && message.kind === "ping") {
        reply(encodeLine({ type: "response", command_id: message.command_id, status: "ok" }));
      }
    }
  });
  return peer;
}

function createSession(peer: MockPeer): IpcSession {
  return new IpcSession(peer.transport, {
    sessionId: "session-1",
    extensionVersion: "0.1.0",
    commandTimeoutMs: 500,
  });
}

describe("IpcSession handshake", () => {
  test("connects after a compatible hello exchange", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    const ack = await session.connect();
    expect(ack.native_version).toBe("0.1.0");
    expect(session.state).toBe("ready");
    expect(peer.received[0]).toMatchObject({
      type: "hello",
      protocol_version: PROTOCOL_VERSION,
      session_id: "session-1",
    });
  });

  test("rejects an incompatible native protocol version", async () => {
    const peer = createPeer({ protocolVersion: PROTOCOL_VERSION + 1 });
    const session = createSession(peer);
    await expect(session.connect()).rejects.toMatchObject({ code: "protocol_version_mismatch" });
    expect(session.state).toBe("stopped");
  });

  test("rejects when the native side saw a different extension protocol", async () => {
    const peer = createPeer({ extensionProtocolVersion: PROTOCOL_VERSION + 1 });
    const session = createSession(peer);
    await expect(session.connect()).rejects.toMatchObject({ code: "protocol_version_mismatch" });
  });
});

describe("IpcSession command validation", () => {
  test("sends the current target and generations with each command", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    session.updateTarget({ targetId: "window-7", targetVersion: 3, observationId: "obs-9" });
    session.advancePermissionGeneration();
    await session.sendCommand({ commandId: "cmd-1", kind: "ping" });
    expect(peer.received[1]).toMatchObject({
      type: "command",
      command_id: "cmd-1",
      session_id: "session-1",
      target_id: "window-7",
      target_version: 3,
      observation_id: "obs-9",
      permission_generation: 1,
      interrupt_generation: 0,
    });
  });

  test("rejects a duplicate command id", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    await session.sendCommand({ commandId: "cmd-1", kind: "ping" });
    await expect(session.sendCommand({ commandId: "cmd-1", kind: "ping" })).rejects.toMatchObject({
      code: "duplicate_command",
    });
  });

  test("records invalid JSON and schema violations without crashing", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.transport.receive("{not json");
    peer.transport.receive(encodeLine({ type: "response", command_id: "unknown", status: "ok" }));
    peer.transport.receive(encodeLine({ type: "mystery" }));
    await session.sendCommand({ commandId: "cmd-1", kind: "ping" });
    expect(session.collectedProtocolErrors.length).toBe(3);
  });

  test("rejects commands before the handshake completes", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await expect(session.sendCommand({ commandId: "cmd-1", kind: "ping" })).rejects.toMatchObject({
      code: "not_ready",
    });
  });
});

describe("IpcSession stop handling", () => {
  test("a stop event rejects pending commands and blocks new ones", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = () => true;
    const pending = session.sendCommand({ commandId: "cmd-1", kind: "ping" });
    peer.respond({
      type: "stop",
      reason: "speech_started",
      session_id: "session-1",
      interrupt_generation: 1,
    });
    await expect(pending).rejects.toMatchObject({ code: "stopped" });
    expect(session.currentInterruptGeneration).toBe(1);
    expect(session.lastStop?.reason).toBe("speech_started");
    expect(session.state).toBe("stopped");
    await expect(session.sendCommand({ commandId: "cmd-2", kind: "ping" })).rejects.toMatchObject({
      code: "stopped",
    });
  });

  test("ignores a stop event from another session", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.respond({
      type: "stop",
      reason: "speech_started",
      session_id: "other-session",
      interrupt_generation: 1,
    });
    expect(session.state).toBe("ready");
    expect(session.collectedProtocolErrors).toContain("stop session mismatch: other-session");
  });

  test("a stop event advances the permission generation", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    const before = session.currentPermissionGeneration;
    peer.respond({
      type: "stop",
      reason: "emergency_stop",
      session_id: "session-1",
      interrupt_generation: 1,
    });
    expect(session.currentPermissionGeneration).toBe(before + 1);
  });

  test("ignores a stale stop generation", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.respond({
      type: "stop",
      reason: "speech_started",
      session_id: "session-1",
      interrupt_generation: 2,
    });
    expect(session.currentInterruptGeneration).toBe(2);
    peer.respond({
      type: "stop",
      reason: "speech_started",
      session_id: "session-1",
      interrupt_generation: 1,
    });
    expect(session.currentInterruptGeneration).toBe(2);
    expect(session.collectedProtocolErrors).toContain("stale stop generation 1");
  });

  test("drops late responses after a stop", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = () => true;
    const pending = session.sendCommand({ commandId: "cmd-1", kind: "ping" });
    peer.respond({
      type: "stop",
      reason: "physical_takeover",
      session_id: "session-1",
      interrupt_generation: 1,
    });
    await expect(pending).rejects.toBeInstanceOf(IpcError);
    peer.respond({ type: "response", command_id: "cmd-1", status: "ok" });
    expect(session.collectedProtocolErrors).toContain("response for unknown command cmd-1");
  });

  test("a transport close stops the session and rejects pending commands", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = () => true;
    const pending = session.sendCommand({ commandId: "cmd-1", kind: "ping" });
    peer.close("pipe closed");
    await expect(pending).rejects.toMatchObject({ code: "stopped" });
    expect(session.lastStop?.reason).toBe("transport_closed");
    expect(session.state).toBe("stopped");
  });

  test("a command times out when no response arrives", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = () => true;
    await expect(session.sendCommand({ commandId: "cmd-1", kind: "ping" })).rejects.toMatchObject({
      code: "command_timeout",
    });
  });
});

describe("IpcSession observation responses", () => {
  const windowInfo = {
    target_id: "window:10",
    hwnd: 10,
    pid: 20,
    title: "Test window",
    bounds: { x: 0, y: 0, width: 400, height: 300 },
    logical_bounds: { x: 0, y: 0, width: 400, height: 300 },
    dpi: 96,
    scale_percent: 100,
    visible: true,
    minimized: false,
  };
  const observation = {
    observation_id: "obs-1",
    target_id: "window:10",
    target_version: 1,
    captured_at_ms: 1700000000000,
    uia_source: "cua-driver",
    window: windowInfo,
    elements: [
      {
        element_id: "s00000001:2",
        role: "button",
        name: "保存",
        bounds: { x: 10, y: 10, width: 80, height: 30 },
        enabled: true,
        actionable: true,
      },
    ],
  };

  test("forwards command params and returns validated list_windows data", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = (message) => {
      if (message.kind !== "list_windows") {
        return false;
      }
      peer.respond({
        type: "response",
        command_id: message.command_id,
        status: "ok",
        data: { windows: [windowInfo], displays: [] },
      });
      return true;
    };
    const result = await session.sendCommand({
      commandId: "cmd-1",
      kind: "list_windows",
      params: { include_image: false },
    });
    expect(peer.received[1]).toMatchObject({
      kind: "list_windows",
      params: { include_image: false },
    });
    expect(result.kind).toBe("list_windows");
    if (result.kind === "list_windows") {
      expect(result.data.windows).toHaveLength(1);
    }
  });

  test("returns typed observation data for observe", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = (message) => {
      if (message.kind !== "observe") {
        return false;
      }
      peer.respond({
        type: "response",
        command_id: message.command_id,
        status: "ok",
        data: observation,
      });
      return true;
    };
    const result = await session.sendCommand({
      commandId: "cmd-1",
      kind: "observe",
      params: { hwnd: 10, include_image: false },
    });
    expect(peer.received[1]).toMatchObject({
      params: { hwnd: 10, include_image: false },
    });
    expect(result.kind).toBe("observe");
    if (result.kind === "observe") {
      expect(result.data.elements[0]?.name).toBe("保存");
      expect(result.data.uia_source).toBe("cua-driver");
    }
  });

  test("rejects response data that does not match the command schema", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = (message) => {
      if (message.kind !== "observe") {
        return false;
      }
      peer.respond({
        type: "response",
        command_id: message.command_id,
        status: "ok",
        data: { observation_id: "obs-1" },
      });
      return true;
    };
    await expect(
      session.sendCommand({ commandId: "cmd-1", kind: "observe" }),
    ).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(session.collectedProtocolErrors).toHaveLength(1);
  });

  test("resolves show_hud without data", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = (message) => {
      if (message.kind !== "show_hud") {
        return false;
      }
      peer.respond({ type: "response", command_id: message.command_id, status: "ok" });
      return true;
    };
    const result = await session.sendCommand({
      commandId: "cmd-1",
      kind: "show_hud",
      params: { selector: "保存", label: "保存ボタンはここです" },
    });
    expect(result).toEqual({ commandId: "cmd-1", status: "ok", kind: "show_hud" });
    expect(peer.received[1]).toMatchObject({
      params: { selector: "保存", label: "保存ボタンはここです" },
    });
  });
});

describe("IpcSession voice events and commands", () => {
  test("parses audio device and voice status responses", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = (message) => {
      if (message.kind === "audio_devices") {
        peer.respond({
          type: "response",
          command_id: message.command_id,
          status: "ok",
          data: { inputs: [{ id: "input:0", name: "Mic", is_default: true }] },
        });
        return true;
      }
      if (
        message.kind === "voice_start" ||
        message.kind === "voice_status" ||
        message.kind === "voice_stop"
      ) {
        peer.respond({
          type: "response",
          command_id: message.command_id,
          status: "ok",
          data: {
            active: message.kind === "voice_start",
            speaking: false,
            device_id: "input:0",
            device_name: "Mic",
            aec_active: true,
            barge_in: true,
          },
        });
        return true;
      }
      return false;
    };
    const devices = await session.sendCommand({ commandId: "cmd-1", kind: "audio_devices" });
    expect(devices).toEqual({
      commandId: "cmd-1",
      status: "ok",
      kind: "audio_devices",
      data: { inputs: [{ id: "input:0", name: "Mic", is_default: true }] },
    });
    const started = await session.sendCommand({
      commandId: "cmd-2",
      kind: "voice_start",
      params: { device_id: "input:0" },
    });
    expect(started.kind).toBe("voice_start");
    if (started.kind === "voice_start") {
      expect(started.data.active).toBe(true);
      expect(started.data.device_id).toBe("input:0");
      expect(started.data.aec_active).toBe(true);
      expect(started.data.barge_in).toBe(true);
    }
  });

  test("dispatches voice events and rejects events for another session", async () => {
    const peer = createPeer();
    const started: number[] = [];
    const finals: Array<{ utteranceId: number; text?: string }> = [];
    const errors: string[] = [];
    const session = new IpcSession(peer.transport, {
      sessionId: "session-1",
      extensionVersion: "0.1.0",
      onSpeechStarted: (event) => started.push(event.utterance_id),
      onSpeechFinal: (event) =>
        finals.push({
          utteranceId: event.utterance_id,
          ...(event.text === undefined ? {} : { text: event.text }),
        }),
      onAudioError: (event) => errors.push(event.code),
    });
    await session.connect();
    peer.respond({ type: "speech_started", session_id: "session-1", utterance_id: 1 });
    peer.respond({
      type: "speech_final",
      session_id: "session-1",
      utterance_id: 1,
      text: "止めて",
    });
    peer.respond({
      type: "audio_error",
      session_id: "session-1",
      code: "capture_error",
      message: "unplugged",
    });
    peer.respond({ type: "speech_started", session_id: "other", utterance_id: 2 });
    expect(started).toEqual([1]);
    expect(finals).toEqual([{ utteranceId: 1, text: "止めて" }]);
    expect(errors).toEqual(["capture_error"]);
    expect(session.collectedProtocolErrors).toHaveLength(1);
  });
});

describe("IpcSession speech commands and playback events", () => {
  test("parses speech status, speak and cancel responses", async () => {
    const peer = createPeer();
    const session = createSession(peer);
    await session.connect();
    peer.onCommand = (message) => {
      if (message.kind === "speech_status" || message.kind === "speech_configure") {
        peer.respond({
          type: "response",
          command_id: message.command_id,
          status: "ok",
          data: {
            recognition_ready: true,
            synthesis_ready: true,
            output_language: "ja",
            playback_active: false,
          },
        });
        return true;
      }
      if (message.kind === "speak") {
        peer.respond({
          type: "response",
          command_id: message.command_id,
          status: "ok",
          data: { playback_id: 3 },
        });
        return true;
      }
      if (message.kind === "cancel_speech") {
        peer.respond({ type: "response", command_id: message.command_id, status: "ok" });
        return true;
      }
      return false;
    };
    const status = await session.sendCommand({ commandId: "cmd-1", kind: "speech_status" });
    expect(status).toEqual({
      commandId: "cmd-1",
      status: "ok",
      kind: "speech_status",
      data: {
        recognition_ready: true,
        synthesis_ready: true,
        output_language: "ja",
        playback_active: false,
      },
    });
    const speak = await session.sendCommand({
      commandId: "cmd-2",
      kind: "speak",
      params: { text: "こんにちは", language: "ja" },
    });
    expect(speak).toEqual({
      commandId: "cmd-2",
      status: "ok",
      kind: "speak",
      data: { playback_id: 3 },
    });
    const cancel = await session.sendCommand({ commandId: "cmd-3", kind: "cancel_speech" });
    expect(cancel).toEqual({ commandId: "cmd-3", status: "ok", kind: "cancel_speech" });
  });

  test("dispatches playback events for the current session", async () => {
    const peer = createPeer();
    const events: string[] = [];
    const session = new IpcSession(peer.transport, {
      sessionId: "session-1",
      extensionVersion: "0.1.0",
      onPlaybackStarted: (event) => events.push(`started:${event.playback_id}`),
      onPlaybackFinished: (event) => events.push(`finished:${event.playback_id}`),
      onPlaybackCancelled: (event) => events.push(`cancelled:${event.playback_id}`),
      onPlaybackError: (event) => events.push(`error:${event.playback_id}:${event.message}`),
    });
    await session.connect();
    peer.respond({ type: "playback_started", session_id: "session-1", playback_id: 1 });
    peer.respond({ type: "playback_finished", session_id: "session-1", playback_id: 1 });
    peer.respond({ type: "playback_cancelled", session_id: "session-1", playback_id: 2 });
    peer.respond({
      type: "playback_error",
      session_id: "session-1",
      playback_id: 3,
      message: "audio device missing",
    });
    peer.respond({ type: "playback_started", session_id: "other", playback_id: 4 });
    expect(events).toEqual([
      "started:1",
      "finished:1",
      "cancelled:2",
      "error:3:audio device missing",
    ]);
    expect(session.collectedProtocolErrors).toHaveLength(1);
  });
});
