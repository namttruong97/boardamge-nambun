import { useEffect, useState } from 'react';
import { SiteFooter, SiteHeader, prefersReducedMotion, useNightMode, type NavPath } from './components/PixelChrome';
import AdminPage from './pages/AdminPage';
import HomePage from './pages/HomePage';
import RulesPage from './pages/RulesPage';

type RoutePath = NavPath;

function resolveRoute(pathname: string): RoutePath {
  if (pathname.startsWith('/rules')) return '/rules';
  if (pathname.startsWith('/admin')) return '/admin';
  return '/';
}

export default function App() {
  const [route, setRoute] = useState<RoutePath>(() => resolveRoute(window.location.pathname));
  const night = useNightMode();

  useEffect(() => {
    const onPopState = () => setRoute(resolveRoute(window.location.pathname));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = (target: RoutePath, search = '') => {
    const nextUrl = search ? `${target}${search.startsWith('?') ? search : `?${search}`}` : target;
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl === currentUrl && target === route) return;
    window.history.pushState({}, '', nextUrl);
    setRoute(target);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // The home page renders the shared pixel chrome itself (it adds the inventory bag to the header).
  if (route === '/') return <HomePage onNavigate={navigate} />;

  return (
    <div className="nb-home flex min-h-screen flex-col">
      <SiteHeader route={route} onNavigate={navigate} />
      <div className="nb-soil h-4" aria-hidden="true" />
      <main className={`nb-checker flex-1 ${route === '/admin' ? 'nb-admin' : ''}`}>
        {route === '/rules' && <RulesPage night={night} />}
        {route === '/admin' && <AdminPage />}
      </main>
      <SiteFooter paused={prefersReducedMotion()} />
    </div>
  );
}
