/**
 * Network and connectivity error classification utilities for Mobile
 */

export function isNetworkError(error) {
  if (!error) return false;
  if (error.isAxiosError && !error.response) return true;
  const code = error.code;
  if (
    code === 'ERR_NETWORK' ||
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET'
  ) {
    return true;
  }
  const message = error.message || '';
  if (/Network Error|net::ERR_|Failed to fetch|NetworkError|load failed/i.test(message)) {
    return true;
  }
  return false;
}

export function isServerError(error) {
  if (!error || !error.response) return false;
  const status = error.response.status;
  return typeof status === 'number' && status >= 500 && status <= 599;
}

export function isOfflineOrServerUnavailable(error) {
  if (isNetworkError(error) || isServerError(error)) return true;
  const status = error?.response?.status;
  return status === 408 || status === 429;
}

export function isAuthRevokedOrInvalid(error) {
  if (!error || !error.response) return false;
  const status = error.response.status;
  if (status === 401) return true;
  // Treat 403 as revoked ONLY if it is a structured backend auth error,
  // never for proxy/WAF/CDN/gateway 403 responses.
  if (status === 403) {
    const data = error.response.data;
    const msg = data?.error?.message || data?.message || '';
    return data?.success === false && /revoked|deactivated|invalid.*token|expired/i.test(msg);
  }
  return false;
}
