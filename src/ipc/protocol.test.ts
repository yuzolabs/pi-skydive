import { describe, expect, test } from "bun:test";
import {
  type ObservationData,
  parseClientMessage,
  parseCommandData,
  parseListWindowsData,
  parseNativeMessage,
  parseObservationData,
} from "./protocol";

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

const displayInfo = {
  id: "display:0",
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  work_area: { x: 0, y: 0, width: 1920, height: 1040 },
  dpi: 96,
  scale_percent: 100,
};

const observation: ObservationData = {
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

describe("command schemas", () => {
  test("accepts the observation and HUD command kinds with optional params", () => {
    for (const kind of ["list_windows", "observe", "show_hud", "clear_hud"]) {
      const parsed = parseClientMessage({
        type: "command",
        command_id: "cmd-1",
        session_id: "session-1",
        target_id: "window:10",
        target_version: 1,
        observation_id: "obs-1",
        permission_generation: 0,
        interrupt_generation: 0,
        kind,
        params: { include_image: false, selector: "保存" },
      });
      expect(parsed.ok).toBe(true);
    }
  });

  test("rejects an unknown command kind", () => {
    const parsed = parseClientMessage({
      type: "command",
      command_id: "cmd-1",
      session_id: "session-1",
      target_id: "window:10",
      target_version: 1,
      observation_id: "obs-1",
      permission_generation: 0,
      interrupt_generation: 0,
      kind: "click",
    });
    expect(parsed.ok).toBe(false);
  });

  test("accepts a response with optional data", () => {
    const parsed = parseNativeMessage({
      type: "response",
      command_id: "cmd-1",
      status: "ok",
      data: { windows: [], displays: [] },
    });
    expect(parsed.ok).toBe(true);
  });
});

describe("command response data parsing", () => {
  test("parses list_windows data", () => {
    const parsed = parseListWindowsData({ windows: [windowInfo], displays: [displayInfo] });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.windows[0]?.target_id).toBe("window:10");
      expect(parsed.value.displays[0]?.scale_percent).toBe(100);
    }
  });

  test("rejects list_windows data with a missing field", () => {
    expect(parseListWindowsData({ windows: [{ hwnd: 10 }], displays: [] }).ok).toBe(false);
  });

  test("parses observation data with and without an image", () => {
    expect(parseObservationData(observation).ok).toBe(true);
    const withImage = parseObservationData({
      ...observation,
      image: { width: 400, height: 300, format: "bmp", byte_length: 480000, data_base64: "Qk0=" },
    });
    expect(withImage.ok).toBe(true);
  });

  test("rejects observation data with a non-boolean actionable flag", () => {
    const invalid = {
      ...observation,
      elements: [{ ...observation.elements[0], actionable: "yes" }],
    };
    expect(parseObservationData(invalid).ok).toBe(false);
  });

  test("routes each command kind to its result shape", () => {
    const windows = parseCommandData("list_windows", { windows: [], displays: [] });
    expect(windows.ok).toBe(true);
    if (windows.ok) {
      expect(windows.value.kind).toBe("list_windows");
    }
    const observed = parseCommandData("observe", observation);
    expect(observed.ok).toBe(true);
    if (observed.ok) {
      expect(observed.value.kind).toBe("observe");
    }
    const shown = parseCommandData("show_hud", undefined);
    expect(shown).toEqual({ ok: true, value: { kind: "show_hud" } });
  });

  test("rejects observation data on a show_hud response kind mismatch", () => {
    const parsed = parseCommandData("observe", { windows: [], displays: [] });
    expect(parsed.ok).toBe(false);
  });
});
