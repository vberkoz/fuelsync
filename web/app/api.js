const cfg = () => window.FUELSYNC_CONFIG || {};
const getApiUrl = () => (cfg().apiUrl || '').replace(/\/+$/, '');
const getCognitoDomain = () => (cfg().cognitoDomain || '').replace(/\/+$/, '');

export const authStore = {
  get idToken() { return localStorage.getItem('idToken'); },
  get accessToken() { return localStorage.getItem('accessToken'); },
  get refreshToken() { return localStorage.getItem('refreshToken'); },
  get email() { return localStorage.getItem('userEmail'); },
  setTokens(idToken, accessToken, refreshToken) {
    if (idToken) localStorage.setItem('idToken', idToken);
    if (accessToken) localStorage.setItem('accessToken', accessToken);
    if (refreshToken) localStorage.setItem('refreshToken', refreshToken);
  },
  setEmail(email) {
    if (email) localStorage.setItem('userEmail', email);
  },
  clear() {
    localStorage.removeItem('idToken');
    localStorage.removeItem('accessToken');
    localStorage.removeItem('refreshToken');
    localStorage.removeItem('userEmail');
    localStorage.removeItem('activeVehicleId');
    localStorage.removeItem('fuelsync_vehicles_cache');
    localStorage.removeItem('fuelsync_settings_cache');
  },
  isAuthenticated() {
    return !!this.idToken;
  }
};

function base64Url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function decodeJwtPayload(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part));
  } catch {
    return {};
  }
}

export async function startGoogleLogin() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = base64Url(bytes);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64Url(digest);

  sessionStorage.setItem('pkce_verifier', verifier);

  const params = new URLSearchParams({
    identity_provider: 'Google',
    response_type: 'code',
    client_id: cfg().clientId,
    scope: 'openid email profile',
    redirect_uri: cfg().redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256'
  });

  window.location.assign(`${getCognitoDomain()}/oauth2/authorize?${params.toString()}`);
}

export async function handleAuthCallback(code) {
  const verifier = sessionStorage.getItem('pkce_verifier');
  if (!verifier) throw new Error('Missing PKCE verifier. Please try signing in again.');
  sessionStorage.removeItem('pkce_verifier');

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: cfg().clientId,
    code,
    redirect_uri: cfg().redirectUri,
    code_verifier: verifier
  });

  const res = await fetch(`${getCognitoDomain()}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id_token) {
    throw new Error(data.error_description || data.error || 'Google sign-in failed');
  }

  authStore.setTokens(data.id_token, data.access_token, data.refresh_token);
  const claims = decodeJwtPayload(data.id_token);
  if (claims.email) authStore.setEmail(claims.email);
}

export function logout() {
  authStore.clear();
  const domain = getCognitoDomain();
  if (domain && cfg().clientId && cfg().logoutUri) {
    const params = new URLSearchParams({
      client_id: cfg().clientId,
      logout_uri: cfg().logoutUri
    });
    window.location.assign(`${domain}/logout?${params.toString()}`);
  } else {
    window.location.assign('/app/login');
  }
}

function isTokenExpiringSoon(token, skewSec = 60) {
  const { exp } = decodeJwtPayload(token);
  if (!exp) return true;
  return exp * 1000 <= Date.now() + skewSec * 1000;
}

let refreshPromise = null;

async function tryRefresh() {
  if (!authStore.refreshToken || !getCognitoDomain() || !cfg().clientId) return false;
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: cfg().clientId,
        refresh_token: authStore.refreshToken
      });
      const res = await fetch(`${getCognitoDomain()}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (!data.id_token) return false;
      authStore.setTokens(data.id_token, data.access_token, null);
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function request(path, options = {}, auth = true) {
  if (auth && authStore.idToken && isTokenExpiringSoon(authStore.idToken) && authStore.refreshToken) {
    await tryRefresh();
  }
  const headers = { ...(options.headers || {}) };
  if (options.body != null && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (auth && authStore.idToken) {
    headers.Authorization = `Bearer ${authStore.idToken}`;
  }
  let res = await fetch(`${getApiUrl()}${path}`, { ...options, headers });

  if (auth && res.status === 401) {
    const refreshed = await tryRefresh();
    if (refreshed) {
      headers.Authorization = `Bearer ${authStore.idToken}`;
      res = await fetch(`${getApiUrl()}${path}`, { ...options, headers });
    }
    if (res.status === 401) {
      authStore.clear();
      window.dispatchEvent(new CustomEvent('fuelsync:unauthorized'));
      throw new Error('Session expired');
    }
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `Request failed (${res.status})`);
  return data;
}

export const api = {
  bootstrap: {
    get: (vehicleId, includeRefills = false) => {
      const p = new URLSearchParams();
      if (vehicleId) p.set('vehicleId', vehicleId);
      if (includeRefills) p.set('includeRefills', '1');
      const qs = p.toString();
      return request(`/bootstrap${qs ? `?${qs}` : ''}`);
    }
  },
  brands: {
    list: () => request('/brands', {}, false)
  },
  vehicles: {
    list: () => request('/vehicles'),
    create: (data) => request('/vehicles', { method: 'POST', body: JSON.stringify(data) }),
    update: (id, data) => request(`/vehicles/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id) => request(`/vehicles/${id}`, { method: 'DELETE' })
  },
  refills: {
    list: (vehicleId, nextToken) => {
      const qs = nextToken ? `?nextToken=${encodeURIComponent(nextToken)}` : '';
      return request(`/vehicles/${vehicleId}/refills${qs}`);
    },
    create: (vehicleId, data) => request(`/vehicles/${vehicleId}/refills`, { method: 'POST', body: JSON.stringify(data) }),
    update: (vehicleId, refillId, data) => request(`/vehicles/${vehicleId}/refills/${refillId}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (vehicleId, refillId) => request(`/vehicles/${vehicleId}/refills/${refillId}`, { method: 'DELETE' })
  },
  expenses: {
    list: (vehicleId, nextToken) => {
      const qs = nextToken ? `?nextToken=${encodeURIComponent(nextToken)}` : '';
      return request(`/vehicles/${vehicleId}/expenses${qs}`);
    },
    create: (vehicleId, data) => request(`/vehicles/${vehicleId}/expenses`, { method: 'POST', body: JSON.stringify(data) }),
    update: (vehicleId, expenseId, data) => request(`/vehicles/${vehicleId}/expenses/${expenseId}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (vehicleId, expenseId) => request(`/vehicles/${vehicleId}/expenses/${expenseId}`, { method: 'DELETE' })
  },
  statistics: {
    get: (vehicleId, range = 'all') => {
      const qs = range && range !== 'all' ? `?range=${encodeURIComponent(range)}` : '';
      return request(`/vehicles/${vehicleId}/statistics${qs}`);
    }
  },
  charts: {
    get: (vehicleId, range = 'all') => {
      const qs = range && range !== 'all' ? `?range=${encodeURIComponent(range)}` : '';
      return request(`/vehicles/${vehicleId}/charts${qs}`);
    }
  },
  analytics: {
    get: (vehicleId, range = 'all') => {
      const qs = range && range !== 'all' ? `?range=${encodeURIComponent(range)}` : '';
      return request(`/vehicles/${vehicleId}/analytics${qs}`);
    }
  },
  settings: {
    get: () => request('/users/settings'),
    update: (data) => request('/users/settings', { method: 'PUT', body: JSON.stringify(data) })
  },
  profile: {
    get: () => request('/users/me'),
    update: (data) => request('/users/me', { method: 'PUT', body: JSON.stringify(data) })
  },
  reminders: {
    list: () => request('/reminders'),
    create: (data) => request('/reminders', { method: 'POST', body: JSON.stringify(data) }),
    delete: (id) => request(`/reminders/${id}`, { method: 'DELETE' })
  },
  categories: {
    list: () => request('/categories'),
    create: (name) => request('/categories', { method: 'POST', body: JSON.stringify({ name }) })
  }
};
