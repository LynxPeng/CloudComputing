import { createRoot } from 'react-dom/client';
import './fonts/index.css';
import './studio.css';
import './overview.css';
import './motion.css';
import { AppProviders } from '@/app/AppProviders';
import { App } from '@/app/App';

createRoot(document.getElementById('root')!).render(
  <AppProviders>
    <App />
  </AppProviders>,
);
