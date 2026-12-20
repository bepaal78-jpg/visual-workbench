import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { applyUiLanguage } from './lib/domI18n';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Visual Workbench: #root container missing in index.html');
}

// English until the saved setting arrives (first paint is never German for English users).
applyUiLanguage('en');

createRoot(container).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
