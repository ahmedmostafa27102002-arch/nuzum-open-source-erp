// ============================================================================
// عميل الاتصال الآمن بالخادم (Zero-LocalStorage Token / httpOnly Cookie Client)
// لا يتم تخزين أي توكن JWT أو سر تشفير في المتصفح نهائياً!
// ============================================================================

const API_BASE_URL = (typeof process !== 'undefined' && process.env?.VITE_API_BASE_URL) || '/api/v1';

function getCsrfTokenFromCookie(): string {
  if (typeof document === 'undefined') return '';
  const match = document.cookie.match(/(?:^|;\s*)nuzum_csrf_token=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : '';
}

export async function apiRequest<T = any>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {})
  };

  const csrfToken = getCsrfTokenFromCookie();
  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  let response = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    credentials: 'include', // يرسل الكوكيز المحمية httpOnly تلقائياً مع كل طلب
    headers
  });

  // تجديد تلقائي صامت للجلسة عند انتهاء صلاحية الـ Access Token (401 أو 403)
  if ((response.status === 401 || response.status === 403) && !endpoint.startsWith('/auth/')) {
    const refreshResp = await fetch(`${API_BASE_URL}/auth/refresh`, {
      method: 'POST',
      credentials: 'include'
    });
    if (refreshResp.ok) {
      headers['X-CSRF-Token'] = getCsrfTokenFromCookie();
      response = await fetch(`${API_BASE_URL}${endpoint}`, {
        ...options,
        credentials: 'include',
        headers
      });
    }
  }

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw new Error(errBody.error || errBody.message || `HTTP Error ${response.status}`);
  }

  return response.json();
}

if (typeof window !== 'undefined') {
  (window as any).nuzumBackendTransport = (endpoint: string, method: string, payload?: any) =>
    apiRequest(endpoint.replace(/^\/api\/v1/, ''), {
      method,
      body: payload ? JSON.stringify(payload) : undefined
    });
}


// ============================================================================
// محرك الاشتراك الفوري متعدد العملات (SAR / USD / EGP) وبوابات الدفع (Moyasar / Stripe / Paymob)
// ============================================================================
export interface SaasCheckoutInput {
  edition: 'GROWTH_CORE' | 'BUSINESS_PRO' | 'ENTERPRISE_HOLDING';
  billingCycle: 'MONTHLY' | 'ANNUAL';
  currency: 'SAR' | 'USD' | 'EGP';
  extraSeats?: number;
  paymentGateway?: 'MOYASAR_MADA_KSA' | 'STRIPE_GLOBAL_USD' | 'PAYMOB_FAWRY_EG';
  paymentReference?: string;
}

export async function fetchSaasCatalogByCurrency(currency = 'SAR') {
  return apiRequest(`/saas/plans?currency=${encodeURIComponent(currency)}`, { method: 'GET' });
}

export async function upgradeTenantSaasSubscription(input: SaasCheckoutInput) {
  return apiRequest('/saas/subscribe', {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      paymentReference: input.paymentReference || `PAY-${input.currency}-${Date.now().toString().slice(-6)}`
    })
  });
}

if (typeof window !== 'undefined') {
  (window as any).nuzumSaasBilling = {
    fetchSaasCatalogByCurrency,
    upgradeTenantSaasSubscription
  };
}
