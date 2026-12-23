import { render } from 'hono/jsx/dom';
import { App } from './App.tsx';
import { loadSession } from './store.ts';
import { initTheme } from './theme.ts';

initTheme();
const root = document.getElementById('root');
if (root) render(<App />, root);
void loadSession();
