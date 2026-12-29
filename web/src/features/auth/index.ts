import { lazy } from 'react';

export const LoginPage = lazy(() => import('./ui/LoginPage').then(m => ({ default: m.LoginPage })));
export const ProfilePage = lazy(() => import('./ui/ProfilePage').then(m => ({ default: m.ProfilePage })));
export { fetchCurrentAccount, logoutAccount } from './api/authApi';
