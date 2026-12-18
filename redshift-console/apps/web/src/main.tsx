import React from 'react';
import ReactDOM from 'react-dom/client';
// Base global styles only: the full index.css embeds ~180 kB of base64 Open Sans fonts in the
// render-blocking stylesheet. Fonts are loaded after first render instead (see below).
import '@cloudscape-design/global-styles/index-base.css';
import './styles.css';
import { App } from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Non-blocking web fonts: text paints immediately in the fallback font stack and switches to
// Open Sans once this separate stylesheet chunk arrives (equivalent to font-display: swap).
void import('cloudscape-fonts.css');
