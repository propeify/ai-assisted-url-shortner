/**
 * API client.
 *
 * Hand-written rather than generated or wrapped in a data-fetching library.
 * The surface is six endpoints; a client this small does not justify a
 * dependency, and the RFC 9457 error handling below is the part that actually
 * matters — a generic client would flatten problem documents into `Error` and
 * lose the `code` that the UI branches on.
 */

export interface Link {
  id: string;
  shortCode: string;
  shortUrl: string;
  destinationUrl: string;
  status: 'active' | 'deleted' | 'disabled';
  redirectStatus: number;
  isCustomAlias: boolean;
  createdAt: string;
  expiresAt: string | null;
}

export interface LinkPage {
  items: Link[];
  nextCursor: string | null;
}

export interface TimeSeriesPoint {
  bucketStart: string;
  totalClicks: number;
  humanClicks: number;
  uniqueVisitors: number;
}

export interface DimensionCount {
  value: string;
  count: number;
}

export interface LinkAnalytics {
  linkId: string;
  shortCode: string;
  totalClicks: number;
  humanClicks: number;
  uniqueVisitors: number;
  firstClickAt: string | null;
  lastClickAt: string | null;
  timeSeries: TimeSeriesPoint[];
  topCountries: DimensionCount[];
  topReferrers: DimensionCount[];
  deviceBreakdown: DimensionCount[];
}

export interface Health {
  status: 'healthy' | 'degraded' | 'unhealthy';
  service: string;
  version: string;
  uptime: number;
  checks: { database: 'up' | 'down'; redis: 'up' | 'down' };
  analyticsBuffered: number;
  circuits: Record<string, { state: string; totalFailures: number }>;
}

/**
 * An error carrying the server's problem document.
 *
 * `code` is preserved deliberately: the UI must distinguish "this alias is
 * taken" from "this URL was blocked as unsafe", and those differ only by code.
 * Matching on `detail` text would break the moment a message is reworded.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly instance: string;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    detail: string,
    instance: string,
    details: Record<string, unknown>,
  ) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.instance = instance;
    this.details = details;
  }

  /** Message suited to a user, with the correlation id when support is needed. */
  get userMessage(): string {
    switch (this.code) {
      case 'UNSAFE_URL':
        return `That destination was rejected: ${this.message}`;
      case 'ALIAS_UNAVAILABLE':
        return this.details['reason'] === 'reserved'
          ? 'That alias is reserved and cannot be used.'
          : 'That alias is already taken.';
      case 'UNAUTHENTICATED':
        return 'Your API key was not accepted. Check it and try again.';
      case 'FORBIDDEN':
        return 'This API key lacks the required permission.';
      case 'RATE_LIMIT_EXCEEDED':
        return 'Rate limit reached. Wait a moment and retry.';
      case 'DEPENDENCY_UNAVAILABLE':
        return 'The service is temporarily degraded. Please retry shortly.';
      case 'INTERNAL_ERROR':
      case 'CODE_GENERATION_EXHAUSTED':
        /* Deliberately generic, mirroring the server. The instance id is what
           lets support join this to the log entry. */
        return `Something went wrong. Quote reference ${this.instance} if you report this.`;
      default:
        return this.message;
    }
  }
}

const API_KEY_STORAGE = 'aus.apiKey';

/**
 * API-key storage.
 *
 * sessionStorage, NOT localStorage: the key is cleared when the tab closes,
 * which bounds exposure on a shared machine. This is still browser-accessible
 * storage and therefore reachable by any XSS on this origin — an accepted
 * limitation for an operator console, and the reason the page ships a
 * restrictive CSP and holds no third-party scripts.
 */
export const apiKeyStore = {
  get: (): string | null => sessionStorage.getItem(API_KEY_STORAGE),
  set: (key: string): void => sessionStorage.setItem(API_KEY_STORAGE, key),
  clear: (): void => sessionStorage.removeItem(API_KEY_STORAGE),
};

const BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const apiKey = apiKeyStore.get();
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  if (apiKey !== null) headers.set('X-API-Key', apiKey);

  const response = await fetch(`${BASE}${path}`, { ...init, headers });

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const body: unknown = text === '' ? {} : JSON.parse(text);

  if (!response.ok) {
    const problem = body as {
      code?: string;
      detail?: string;
      instance?: string;
      errors?: Record<string, unknown>;
    };
    throw new ApiError(
      response.status,
      problem.code ?? 'UNKNOWN',
      problem.detail ?? response.statusText,
      problem.instance ?? 'unknown',
      problem.errors ?? {},
    );
  }

  return body as T;
}

export const api = {
  createLink: (input: {
    url: string;
    alias?: string;
    expiresAt?: string;
    redirectStatus?: number;
  }): Promise<Link> =>
    request<Link>('/api/v1/links', { method: 'POST', body: JSON.stringify(input) }),

  listLinks: (
    params: { cursor?: string; limit?: number; search?: string } = {},
  ): Promise<LinkPage> => {
    const query = new URLSearchParams();
    if (params.cursor !== undefined) query.set('cursor', params.cursor);
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    if (params.search !== undefined && params.search !== '') query.set('search', params.search);
    const suffix = query.toString();
    return request<LinkPage>(`/api/v1/links${suffix === '' ? '' : `?${suffix}`}`);
  },

  deleteLink: (id: string): Promise<void> =>
    request<void>(`/api/v1/links/${id}`, { method: 'DELETE' }),

  getAnalytics: (id: string, granularity: 'hour' | 'day' = 'day'): Promise<LinkAnalytics> =>
    request<LinkAnalytics>(`/api/v1/links/${id}/analytics?granularity=${granularity}`),

  /* Unauthenticated, so it works before a key is entered — which is what makes
     it usable as a "is the backend even up?" check on the login screen. */
  health: (): Promise<Health> => request<Health>('/health'),
};
