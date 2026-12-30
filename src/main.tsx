import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';
import './design/system.css';
import './design/mobile.css';
import './design/account.css';
import { installDesignTokens } from './design/tokens';
import { accountConfig } from './account/config';
import { takeReturn } from './account/login';
import { startAccount } from './store/useAccount';

if (accountConfig) document.documentElement.dataset.accounts = '';
// The token leaves the address bar before this returns. Checking it finishes later.
const login = takeReturn(accountConfig?.clientId);

installDesignTokens();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

void login.then(startAccount);
