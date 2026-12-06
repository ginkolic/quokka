import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
import { initAppearance } from './lib/appearance.ts';
import { applyLegacyRedirect } from './lib/router.ts';
import { PAIR_PATH, PairPage } from './pages/pair.tsx';
import './styles.css';

initAppearance();
if (window.location.pathname !== PAIR_PATH) {
  applyLegacyRedirect();
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>{window.location.pathname === PAIR_PATH ? <PairPage /> : <App />}</StrictMode>,
);
