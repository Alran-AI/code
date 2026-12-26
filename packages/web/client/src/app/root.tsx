/**
 * Root of the Alran web UI. Wraps everything in AuthProvider (HttpOnly
 * session cookie state). Routes conditionally render the login screen when
 * unsigned in, otherwise the app shell.
 */
import { useEffect, useState, type ComponentType } from 'react';
import { useAuth, AuthProvider } from '../shared/lib/authContext';
import { Shell } from './shell/Shell';
import { LoginScreen } from './login';
import { resolveRoute, navigate, getPath, onNavigate, type RouteDef } from '../shared/lib/router';
import { REGISTRY } from './registry';

const ROUTES: RouteDef[] = [
  { path: '/', element: Shell as unknown as RouteDef['element'], title: 'Sessions' },
  { path: '/sessions/:sessionId', element: Shell as unknown as RouteDef['element'], title: 'Session' },
  ...REGISTRY,
];

export function Root() {
  const { signedIn, checking } = useAuth();
  const [path, setPath] = useState(getPath());
  const [match, setMatch] = useState(resolveRoute(ROUTES, path));

  useEffect(() => {
    return onNavigate((next) => {
      setPath(next);
      setMatch(resolveRoute(ROUTES, next));
    });
  }, []);

  useEffect(() => {
    if (path !== getPath()) navigate(getPath(), true);
  }, [path]);

  if (checking) return null;
  if (!signedIn) return <LoginScreen onSignedIn={() => {}} />;
  if (!match) return null;
  const Element = match.route.element as unknown as ComponentType<Record<string, string>>;
  return <Element {...match.params} />;
}

export function App() {
  return (
    <AuthProvider baseUrl="">
      <Root />
    </AuthProvider>
  );
}

export default App;
