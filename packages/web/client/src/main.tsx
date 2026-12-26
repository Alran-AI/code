import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './shell/App.tsx';
import './styles/tokens.css';
import './styles/app.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
