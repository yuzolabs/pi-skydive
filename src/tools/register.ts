import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import type { SkydiveToolRuntime } from "../runtime/skydive";
import { createDesktopToolSpecs } from "./desktop";
import type { ToolTextResult } from "./format";
import { createOperationToolSpecs } from "./operation";

export interface DesktopToolSpec<TParams extends TSchema> {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: TParams;
  run(params: Static<TParams>): Promise<ToolTextResult>;
}

export interface DesktopToolRegistrar {
  registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = unknown>(
    tool: ToolDefinition<TParams, TDetails, TState>,
  ): void;
}

export interface DesktopToolContextLike {
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
  model?: { readonly provider: string; readonly id: string } | undefined;
}

function registerToolSpec<TParams extends TSchema>(
  pi: DesktopToolRegistrar,
  spec: DesktopToolSpec<TParams>,
  onContext?: (ctx: DesktopToolContextLike) => void,
): void {
  pi.registerTool<TParams, Record<string, unknown>>({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    promptSnippet: spec.promptSnippet,
    parameters: spec.parameters,
    executionMode: "sequential",
    defaultActive: false,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      onContext?.(ctx);
      return spec.run(params);
    },
  });
}

export function registerDesktopTools(
  pi: DesktopToolRegistrar,
  runtime: SkydiveToolRuntime,
  onContext?: (ctx: DesktopToolContextLike) => void,
): void {
  const specs = createDesktopToolSpecs(runtime);
  const operations = createOperationToolSpecs(runtime);
  registerToolSpec(pi, specs.windows, onContext);
  registerToolSpec(pi, specs.observe, onContext);
  registerToolSpec(pi, specs.showHud, onContext);
  registerToolSpec(pi, specs.clearHud, onContext);
  registerToolSpec(pi, operations.act, onContext);
  registerToolSpec(pi, operations.browserTabs, onContext);
  registerToolSpec(pi, operations.browserObserve, onContext);
  registerToolSpec(pi, operations.browserAct, onContext);
  registerToolSpec(pi, operations.stop, onContext);
}
