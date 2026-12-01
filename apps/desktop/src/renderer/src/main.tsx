import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import AppV4 from './v4/AppV4.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import './styles.css';
import './v4/v4-styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <AppV4 />
    </ErrorBoundary>
  </StrictMode>
);

