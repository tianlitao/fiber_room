import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ccc } from '@ckb-ccc/connector-react'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ccc.Provider
      defaultClient={new ccc.ClientPublicTestnet()}
      clientOptions={[
        {
          name: 'CKB Testnet',
          client: new ccc.ClientPublicTestnet(),
        },
      ]}
    >
      <App />
    </ccc.Provider>
  </StrictMode>,
)

if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}
