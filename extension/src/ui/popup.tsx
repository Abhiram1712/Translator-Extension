import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/main.css';

document.body.classList.add('is-popup');
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App surface="popup" />
  </React.StrictMode>
);
