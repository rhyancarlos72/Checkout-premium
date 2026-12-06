import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, StrictMode, Suspense, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { PageLoader } from './components/ui';
// Fontes servidas pelo próprio site (sem bloquear a renderização com o Google Fonts)
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/outfit/latin-400.css';
import '@fontsource/outfit/latin-500.css';
import '@fontsource/outfit/latin-600.css';
import '@fontsource/outfit/latin-700.css';
import '@fontsource/outfit/latin-800.css';
import '@fontsource/poppins/latin-400.css';
import '@fontsource/poppins/latin-500.css';
import '@fontsource/poppins/latin-600.css';
import '@fontsource/poppins/latin-700.css';
import '@fontsource/poppins/latin-800.css';
import './index.css';
import CheckoutPage from './pages/checkout/CheckoutPage';

// Painel carregado sob demanda → o checkout fica leve e rápido
const AdminApp = lazy(() => import('./pages/admin/AdminApp'));
// Página do Pix em arquivo separado: o checkout baixa menos código na primeira visita
const PaymentPage = lazy(() => import('./pages/checkout/PaymentPage'));
// Área de membros do aluno (estilo Netflix), também sob demanda
const MembersApp = lazy(() => import('./pages/members/MembersApp'));
// Página de vendas de upsell (VSL + pagamento na própria página)
const OfferPage = lazy(() => import('./pages/offer/OfferPage'));
const StoreApp = lazy(() => import('./pages/store/StoreApp'));

// Links de e-mail do Supabase (recuperação/convite) podem cair na raiz: leva para a tela de nova senha mantendo o token.
function RootRedirect() {
  const { hash } = useLocation();
  const isAuthLink = /type=(recovery|invite|signup|magiclink)|error_description/.test(hash);
  return <Navigate to={(isAuthLink ? '/admin/nova-senha' : '/admin') + hash} replace />;
}

// Ao trocar de página (ex.: "Finalizar compra" → página do Pix), começa do topo, onde ficam o QR Code e o código Pix.
// Sem isso o navegador mantém a rolagem da página anterior e o cliente cai no meio/fim da página do Pix.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
function ScrollToTop() {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

const qc = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, staleTime: 15_000 } } });

// Parte da página não baixou (ex.: link aberto com uma versão antiga do site em cache, depois de uma publicação):
// recarrega 1 vez para pegar a versão nova, em vez de ficar carregando para sempre.
window.addEventListener('vite:preloadError', (e) => {
  try {
    if (sessionStorage.getItem('ck_reloaded')) return;
    sessionStorage.setItem('ck_reloaded', '1');
  } catch {
    /* sem armazenamento: recarrega mesmo assim (só acontece em erro de carregamento) */
  }
  e.preventDefault();
  window.location.reload();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <ScrollToTop />
        <Suspense fallback={<PageLoader />}>
          <Routes>
            <Route path="/checkout" element={<CheckoutPage />} />
            <Route path="/c/:slug" element={<CheckoutPage />} />
            <Route path="/pedido/:token" element={<PaymentPage />} />
            <Route path="/oferta/:slug" element={<OfferPage />} />
            <Route path="/loja/*" element={<StoreApp />} />
            <Route path="/admin/*" element={<AdminApp />} />
            <Route path="/membros/*" element={<MembersApp />} />
            <Route path="*" element={<RootRedirect />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
