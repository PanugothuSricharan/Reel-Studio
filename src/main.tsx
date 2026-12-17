import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(<App />);

// Dev-only handle for automated checks (not in production builds).
if (import.meta.env.DEV) {
  void Promise.all([import('./model/store'), import('./api'), import('./ui/actions'), import('./engine/exporter'), import('./engine/player'), import('./ui/LeftPanel'), import('./engine/mediaPool'), import('./engine/compositor'), import('./engine/captions'), import('./ui/roughCutRun'), import('./engine/align'), import('./engine/roughcut')])
    .then(([store, api, actions, exporter, player, left, media, comp, cap, rcr, al, rce]) => { (window as any).__rs = { ...store, ...api, ...actions, ...exporter, ...player, ...left, ...media, ...comp, ...cap, ...rcr, ...al, ...rce }; });
}
