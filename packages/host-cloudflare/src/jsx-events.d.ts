// The Worker bundles the web view, whose pages Hono's JSX renders, and
// Hono's JSX types name the browser's event types for the handlers an
// element may have. The Workers types have none of them, and the DOM
// library cannot sit beside the Workers types, which declare the same
// globals otherwise. So each is declared here as an event and nothing more:
// a type alone, with no value, so the Worker's code can name none to make
// one, and the server renders no handler (the web package bars them).
export {};

declare global {
  // biome-ignore-start lint/suspicious/noEmptyInterface: each stands for a browser's event type the Worker never sees.
  interface AnimationEvent extends Event {}
  interface ClipboardEvent extends Event {}
  interface CompositionEvent extends Event {}
  interface DragEvent extends Event {}
  interface FocusEvent extends Event {}
  interface FormDataEvent extends Event {}
  interface InputEvent extends Event {}
  interface KeyboardEvent extends Event {}
  interface MouseEvent extends Event {}
  interface PointerEvent extends Event {}
  interface TouchEvent extends Event {}
  interface TransitionEvent extends Event {}
  interface WheelEvent extends Event {}
  // biome-ignore-end lint/suspicious/noEmptyInterface: each stands for a browser's event type the Worker never sees.
}
