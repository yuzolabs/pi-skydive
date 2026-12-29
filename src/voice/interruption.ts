export type VoiceSessionState =
  | "idle"
  | "listening"
  | "executing"
  | "speaking"
  | "interrupted"
  | "recognizing"
  | "reobserving"
  | "paused"
  | "stopped";

export type UtteranceKind = "correction" | "stop_request" | "unknown";

export interface SpeechFinalInput {
  readonly text: string;
  readonly generation: number;
}

export interface SpeechStartedOutcome {
  readonly interrupted: boolean;
  readonly generation: number;
}

export type SpeechFinalOutcome =
  | { readonly kind: "ignored_stale"; readonly generation: number }
  | { readonly kind: "ignored_inactive"; readonly generation: number }
  | { readonly kind: "instruction"; readonly generation: number; readonly text: string }
  | { readonly kind: "correction"; readonly generation: number; readonly text: string }
  | { readonly kind: "stop_request"; readonly generation: number; readonly text: string }
  | { readonly kind: "unknown"; readonly generation: number; readonly text: string };

const STANDALONE_STOP_PATTERNS: readonly RegExp[] = [
  /^(止めて|やめて|止まって|停止|ストップ|ちょっと待って|待って|キャンセル)[!！。.\s]*$/,
  /^(stop|stop now|wait|wait a second|hold on|cancel)[!！。.\s]*$/i,
];

const BARE_NEGATION_PATTERNS: readonly RegExp[] = [
  /^(違う|ちがう|違って|wrong|no|nope)[!！。.\s]*$/i,
];

const CORRECTION_PATTERNS: readonly RegExp[] = [
  /違う/,
  /ちがう/,
  /違って/,
  /間違/,
  /じゃなく/,
  /ではなく/,
  /の方/,
  /\bwrong\b/i,
  /\binstead\b/i,
  /\brather\b/i,
  /\bnot\b[^.?!]*\bbut\b/i,
  /\bno\b/i,
];

const STOP_PATTERNS: readonly RegExp[] = [
  /止めて/,
  /やめて/,
  /止まって/,
  /停止/,
  /ストップ/,
  /ちょっと待って/,
  /待って/,
  /キャンセル/,
  /\bstop\b/i,
  /\bcancel\b/i,
  /\bwait\b/i,
  /\bhold on\b/i,
];

export function isStandaloneStopCommand(text: string): boolean {
  const normalized = text.trim();
  if (normalized.length === 0) {
    return false;
  }
  return STANDALONE_STOP_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isBareNegation(text: string): boolean {
  const normalized = text.trim();
  if (normalized.length === 0) {
    return false;
  }
  return BARE_NEGATION_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function classifyUtterance(text: string): UtteranceKind {
  const normalized = text.trim();
  if (normalized.length === 0) {
    return "unknown";
  }
  if (
    isStandaloneStopCommand(normalized) ||
    STOP_PATTERNS.some((pattern) => pattern.test(normalized))
  ) {
    return "stop_request";
  }
  if (isBareNegation(normalized)) {
    return "stop_request";
  }
  if (CORRECTION_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "correction";
  }
  return "unknown";
}

export class VoiceInterruptionController {
  private stateValue: VoiceSessionState = "idle";
  private generationValue = 0;

  get state(): VoiceSessionState {
    return this.stateValue;
  }

  get generation(): number {
    return this.generationValue;
  }

  get active(): boolean {
    return this.stateValue !== "idle" && this.stateValue !== "stopped";
  }

  get paused(): boolean {
    return this.stateValue === "paused" || this.stateValue === "reobserving";
  }

  start(): void {
    if (this.stateValue === "stopped" || this.stateValue === "idle") {
      this.stateValue = "listening";
    }
  }

  stop(): void {
    if (this.stateValue === "stopped") {
      return;
    }
    this.generationValue += 1;
    this.stateValue = "stopped";
  }

  reset(): void {
    this.stateValue = "idle";
  }

  instructionConfirmed(): void {
    if (this.stateValue === "listening") {
      this.stateValue = "executing";
    }
  }

  responseStarted(): void {
    if (this.stateValue === "executing" || this.stateValue === "listening") {
      this.stateValue = "speaking";
    }
  }

  responseFinished(): void {
    if (this.stateValue === "speaking") {
      this.stateValue = "listening";
    }
  }

  turnCompleted(): void {
    if (this.stateValue === "executing" || this.stateValue === "speaking") {
      this.stateValue = "listening";
    }
  }

  responseFailed(): void {
    this.turnCompleted();
  }

  recognitionFailed(): void {
    if (this.stateValue === "recognizing") {
      this.stateValue = "listening";
    } else if (this.stateValue === "interrupted") {
      this.stateValue = "paused";
    }
  }

  speechStarted(): SpeechStartedOutcome {
    if (!this.active) {
      return { interrupted: false, generation: this.generationValue };
    }
    this.generationValue += 1;
    if (this.stateValue === "listening") {
      this.stateValue = "recognizing";
      return { interrupted: false, generation: this.generationValue };
    }
    this.stateValue = "interrupted";
    return { interrupted: true, generation: this.generationValue };
  }

  speechFinal(input: SpeechFinalInput): SpeechFinalOutcome {
    if (input.generation !== this.generationValue) {
      return { kind: "ignored_stale", generation: this.generationValue };
    }
    if (!this.active) {
      return { kind: "ignored_inactive", generation: this.generationValue };
    }
    const text = input.text.trim();
    const generation = this.generationValue;
    if (this.stateValue === "interrupted") {
      this.stateValue = "recognizing";
      const kind = classifyUtterance(text);
      if (kind === "correction") {
        this.stateValue = "reobserving";
        return { kind, generation, text };
      }
      this.stateValue = "paused";
      return { kind, generation, text };
    }
    if (this.stateValue === "recognizing") {
      if (text.length === 0) {
        this.stateValue = "listening";
        return { kind: "instruction", generation, text };
      }
      if (isStandaloneStopCommand(text)) {
        this.stateValue = "paused";
        return { kind: "stop_request", generation, text };
      }
      this.stateValue = "listening";
      return { kind: "instruction", generation, text };
    }
    return { kind: "ignored_inactive", generation };
  }

  correctionFailed(): void {
    if (this.stateValue === "reobserving") {
      this.stateValue = "paused";
    }
  }

  instructionValidated(): void {
    if (this.stateValue === "reobserving") {
      this.stateValue = "executing";
    }
  }

  resume(): void {
    if (
      this.stateValue === "paused" ||
      this.stateValue === "reobserving" ||
      this.stateValue === "interrupted"
    ) {
      this.stateValue = "listening";
    }
  }
}

export class VoiceUtteranceGenerations {
  private readonly generations = new Map<number, number>();

  record(utteranceId: number, generation: number): void {
    this.generations.set(utteranceId, generation);
  }

  take(utteranceId: number): number | undefined {
    const generation = this.generations.get(utteranceId);
    this.generations.delete(utteranceId);
    return generation;
  }

  clear(): void {
    this.generations.clear();
  }
}
