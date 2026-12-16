/**
 * Talking to the Skydive service from a page: where it is, the access token from the link the
 * service printed (#token=…, kept for this tab only), and JSON requests that carry it.
 */
const TOKEN_KEY = 'skydive-token';

export const NO_TOKEN = 'This page has no valid access token. Open the console link the Skydive service printed when it started (it ends in #token=…).';

/** The token from #token=… (then removed from the address bar), this tab's saved one, or ''. */
export function readToken() {
    const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
    if (fromHash) {
        sessionStorage.setItem(TOKEN_KEY, fromHash);
        history.replaceState(null, '', location.pathname + location.search);
    }
    return window.SKYDIVE_TOKEN ?? sessionStorage.getItem(TOKEN_KEY) ?? '';
}

export function serviceBase() {
    return String(window.SKYDIVE_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
}

/**
 * @returns {(path: string, opts?: {method?: string, body?: unknown}) => Promise<any>} a request
 *   function that throws an Error carrying the service's `error` text, `status` and `field`.
 */
export function createApi(base, token) {
    return async (path, { method = 'GET', body } = {}) => {
        const headers = { 'x-skydive-token': token };
        if (body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const data = res.status === 204 ? null : await res.json().catch(() => null);
        if (!res.ok) {
            const err = new Error(data?.error ?? `HTTP ${res.status}`);
            err.status = res.status;
            err.field = data?.field;
            throw err;
        }
        return data;
    };
}
