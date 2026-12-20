import type { SignalLike } from 'hono/jsx';

declare module 'hono/jsx' {
  namespace JSX {
    interface IntrinsicElements {
      button: HTMLAttributes & {
        commandfor?: string | SignalLike<string>;
        command?: string | SignalLike<string>;
      };
      dialog: HTMLAttributes & {
        closedby?: 'any' | 'closerequest' | 'none' | SignalLike<'any' | 'closerequest' | 'none'>;
      };
    }
  }
}

export {};
