import type { SignalLike } from 'hono/jsx';

declare module 'hono/jsx' {
  namespace JSX {
    interface IntrinsicElements {
      dialog: HTMLAttributes & {
        closedby?: 'any' | 'closerequest' | 'none' | SignalLike<'any' | 'closerequest' | 'none'>;
      };
    }
  }
}

export {};
