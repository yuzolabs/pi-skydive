import { execFileSync } from "node:child_process";
import { SkydiveRuntime } from "../src/commands/skydive";
import { resolveNativeBinaryInfo } from "../src/runtime/native-process";

const OBSERVE_TO_HUD_LIMIT_MS = 300;
const SAMPLES = 10;
const WS_EX_TOPMOST = 0x8;
const WS_EX_TRANSPARENT = 0x20;
const WS_EX_LAYERED = 0x80000;
const WS_EX_NOACTIVATE = 0x8000000;
const REQUIRED_EX_STYLE = WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE;

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

interface OverlayState {
  present: boolean;
  visible: boolean;
  exStyle: number;
}

function readOverlayState(): OverlayState {
  const script = [
    'Add-Type @"',
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class HudProbe {",
    '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);',
    '  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    "}",
    '"@',
    '$handle = [HudProbe]::FindWindow("PiSkydiveHudOverlay", $null)',
    "if ($handle -eq [IntPtr]::Zero) {",
    '  Write-Output "0 0 false"',
    "} else {",
    "  $style = [HudProbe]::GetWindowLong($handle, -20)",
    "  $visible = [HudProbe]::IsWindowVisible($handle).ToString().ToLowerInvariant()",
    '  Write-Output ("1 " + $style + " " + $visible)',
    "}",
  ].join("\n");
  const output = execFileSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
  }).trim();
  const [present, exStyle, visible] = output.split(/\s+/);
  return {
    present: present === "1",
    exStyle: Number.parseInt(exStyle ?? "0", 10),
    visible: visible === "true",
  };
}

async function main(): Promise<number> {
  const binary = resolveNativeBinaryInfo();
  console.log(
    `native binary: ${binary.path} (source=${binary.source} verified=${binary.verified})`,
  );
  const runtime = new SkydiveRuntime((notification) => {
    console.log(`[${notification.level}] ${notification.message}`);
  });
  runtime.setApprovalPrompt({
    confirm: async () => true,
    select: async (_title, options) => options[0],
  });
  try {
    const listing = await runtime.listWindows();
    console.log(`windows=${listing.windows.length} displays=${listing.displays.length}`);
    const override = process.env.SKYDIVE_TEST_HWND;
    const window =
      override !== undefined && override.length > 0
        ? listing.windows.find((entry) => entry.hwnd === Number.parseInt(override, 10))
        : listing.windows.find((entry) => entry.title.trim().length > 0);
    if (window === undefined) {
      console.error("no visible window is available to observe; set SKYDIVE_TEST_HWND");
      return 1;
    }
    console.log(`target ${window.target_id} "${window.title}"`);

    const first = await runtime.observeWindow(window.hwnd, { includeImage: false });
    console.log(
      `observe: uia_source=${first.uia_source} elements=${first.elements.length} window="${first.window.title}"`,
    );
    if (first.uia_source !== "cua-driver") {
      console.error("cua-driver is unavailable; set SKYDIVE_CUA_DRIVER to a cua-driver executable");
      return 1;
    }
    if (first.elements.length === 0) {
      console.error("the target window exposed no UI Automation elements");
      return 1;
    }
    const firstElement = first.elements.find((element) => element.actionable) ?? first.elements[0];
    if (firstElement === undefined) {
      console.error("no element is available for the HUD");
      return 1;
    }

    await runtime.showHud({ elementId: firstElement.element_id, label: "ここです" });
    const shown = readOverlayState();
    console.log(
      `overlay shown: present=${shown.present} visible=${shown.visible} exstyle=0x${shown.exStyle.toString(16)}`,
    );
    if (
      !shown.present ||
      !shown.visible ||
      (shown.exStyle & REQUIRED_EX_STYLE) !== REQUIRED_EX_STYLE
    ) {
      console.error(
        `HUD overlay is missing click-through styles: required=0x${REQUIRED_EX_STYLE.toString(16)} actual=0x${shown.exStyle.toString(16)}`,
      );
      return 1;
    }
    await runtime.clearHud();
    const hidden = readOverlayState();
    if (hidden.visible) {
      console.error("HUD overlay is still visible after clear_hud");
      return 1;
    }
    console.log("overlay hidden after clear_hud");

    const durations: number[] = [];
    for (let index = 0; index < SAMPLES; index += 1) {
      const startedAt = performance.now();
      const observation = await runtime.observeWindow(window.hwnd, { includeImage: false });
      const element =
        observation.elements.find((entry) => entry.actionable) ?? observation.elements[0];
      if (element === undefined) {
        console.error(`sample ${index + 1} observed no element`);
        return 1;
      }
      await runtime.showHud({ elementId: element.element_id, label: "ここです" });
      durations.push(performance.now() - startedAt);
      await runtime.clearHud();
    }
    const medianDuration = median(durations);
    console.log(
      `observe->hud median ${medianDuration.toFixed(1)} ms (${SAMPLES} samples: ${durations.map((value) => value.toFixed(1)).join(", ")})`,
    );
    if (medianDuration > OBSERVE_TO_HUD_LIMIT_MS) {
      console.error(
        `observe->hud median ${medianDuration.toFixed(1)} ms exceeds the ${OBSERVE_TO_HUD_LIMIT_MS} ms limit`,
      );
      return 1;
    }
    console.log("OK desktop observation and HUD verified");
    return 0;
  } finally {
    await runtime.stop();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exitCode = 1;
  },
);
