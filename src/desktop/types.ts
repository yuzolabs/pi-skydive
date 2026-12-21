export type MouseButton = "left" | "right" | "middle";

export type DesktopAction =
  | {
      readonly kind: "mouse_move";
      readonly x?: number;
      readonly y?: number;
      readonly elementId?: string;
    }
  | {
      readonly kind: "click";
      readonly x?: number;
      readonly y?: number;
      readonly elementId?: string;
      readonly button?: MouseButton;
      readonly count?: 1 | 2 | 3;
    }
  | {
      readonly kind: "drag";
      readonly fromX: number;
      readonly fromY: number;
      readonly toX: number;
      readonly toY: number;
      readonly button?: MouseButton;
    }
  | {
      readonly kind: "scroll";
      readonly x?: number;
      readonly y?: number;
      readonly elementId?: string;
      readonly direction: "vertical" | "horizontal";
      readonly amount: number;
    }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "key"; readonly keys: readonly string[] }
  | { readonly kind: "window_focus" }
  | { readonly kind: "window_move"; readonly x: number; readonly y: number }
  | { readonly kind: "window_resize"; readonly width: number; readonly height: number };
