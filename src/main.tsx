import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ThemeProvider } from '@/components/theme-provider';
import { AuthProvider } from '@/lib/auth';
import { SiteConfigProvider } from '@/lib/site-config';
import { Toaster } from '@/components/ui/sonner';
import App from './App';
import { ErrorBoundary } from '@/components/error-boundary';
import { setupQueryCachePersistence } from '@/lib/query-cache';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 15_000,
    },
  },
});

// 刷新后先从 localStorage 恢复公共列表/分类等缓存，再在后台按 staleTime 刷新
setupQueryCachePersistence(queryClient);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeProvider>
      <SiteConfigProvider>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <AuthProvider>
              <TooltipProvider>
                <ErrorBoundary>
                  <App />
                  <Toaster />
                </ErrorBoundary>
              </TooltipProvider>
            </AuthProvider>
          </BrowserRouter>
        </QueryClientProvider>
      </SiteConfigProvider>
    </ThemeProvider>
  </StrictMode>,
);
