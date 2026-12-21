export const PLAYWRIGHT_CORE_VERSION = "1.66.1";
export const CHROMIUM_CANDIDATE = "ungoogled-chromium 159.0.8154.58-1.1";

export class BrowserDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserDependencyError";
  }
}

export interface PlaywrightCoreModule {
  readonly chromium: {
    readonly launchPersistentContext: (...args: never[]) => Promise<unknown>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlaywrightCoreModule(value: unknown): value is PlaywrightCoreModule {
  if (!isRecord(value)) {
    return false;
  }
  const chromium = value.chromium;
  if (!isRecord(chromium)) {
    return false;
  }
  return typeof chromium.launchPersistentContext === "function";
}

export type ModuleImporter = (moduleName: string) => Promise<unknown>;

const defaultImporter: ModuleImporter = (moduleName) => import(moduleName);

export async function loadPlaywrightCore(
  importer: ModuleImporter = defaultImporter,
): Promise<PlaywrightCoreModule> {
  const moduleName = "playwright-core";
  let loaded: unknown;
  try {
    loaded = await importer(moduleName);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BrowserDependencyError(
      `playwright-core ${PLAYWRIGHT_CORE_VERSION} is not available (${detail}); adding the dependency requires approval`,
    );
  }
  if (!isPlaywrightCoreModule(loaded)) {
    throw new BrowserDependencyError(
      "playwright-core does not expose chromium.launchPersistentContext",
    );
  }
  return loaded;
}
