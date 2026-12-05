import { createRoot } from 'react-dom/client';
import App from './App';
import { initializeAppearance } from './appearance';
import { automaticPreferences } from './sync/automatic-preferences';
import './global.scss';

initializeAppearance();
automaticPreferences.attach();
createRoot(document.getElementById('root')!).render(<App />);
