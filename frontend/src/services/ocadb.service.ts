import { Injectable, signal, computed, inject } from '@angular/core';
import { environment } from '../environments/environment';

export type FileClassification = 'raw' | 'zdf' | 'master' | 'source' | 'tmp' | 'test';
export type StorageStatusType = 'not_stored' | 'deleted' | 'stored' | 'corrupted' | 'requested' | 'scheduled' | 'on_demand' | 'queued' | 'storing';

export interface StorageLocationStatus {
  ready: boolean;
  check_needed: boolean;
  status: StorageStatusType;
  expected_time?: string | null;
}

export interface StorageStatus {
  observatory: StorageLocationStatus;
  hub: StorageLocationStatus;
  cloud: StorageLocationStatus;
}

export interface FitsFile {
  _id?: string | null;
  filename: string;
  file_class: FileClassification;
  path?: string | null;
  filesize?: number | null;
  mtime?: string | null;
  digest?: string | null;
  observation_id?: string | null;
  obs_name: string;
  source_filenames: string[];
  image_type?: string | null;
  file_status: StorageStatus;
  access_tags: string[];
  created_at?: string | null;
  updated_at?: string | null;
  metadata: Record<string, any>;
}

export interface FitsHeader {
  OBJECT?: string | null;
  TELESCOP?: string | null;
  INSTRUME?: string | null;
  FILTER?: string | null;
  EXPTIME?: number | null;
  'DATE-OBS'?: string | null;
  IMAGETYP?: string | null;
  OBSTYPE?: string | null;
  AIRMASS?: number | null;
  RA?: number | null;
  DEC?: number | null;
  JD?: number | null;
  OBSERVER?: string | null;
  'OBS-PROG'?: string | null;
  NAXIS1?: number | null;
  NAXIS2?: number | null;
  [key: string]: any;
}

export interface ViewerConf {
  pinnedFields: string[];
  fieldOrder: string[];
}

export const DEFAULT_VIEWER_CONF: ViewerConf = {
  pinnedFields: ['TELESCOP', 'DATE-OBS', 'FILTER', 'EXPTIME', 'AIRMASS', 'PI', 'SCIPROG', 'INSTRUME', 'RA', 'RA_TEL', 'OBSTYPE', 'IMAGETYP'],
  fieldOrder:   ['TELESCOP', 'DATE-OBS', 'FILTER', 'EXPTIME', 'AIRMASS', 'PI', 'SCIPROG', 'INSTRUME', 'RA', 'RA_TEL', 'OBSTYPE', 'IMAGETYP'],
};

export interface Observation {
  _id: string | null;
  obs_name: string;
  file_name?: string | null;
  object_id?: string | null;
  files: FitsFile[];
  filetypes?: string[];
  obs_tags?: string[];
  fits_header: FitsHeader;
  metadata: Record<string, any>;
  created_at?: string | null;
  updated_at?: string | null;
  oca_jd?: number | null;
}

export interface FileLineageNode {
  file_class: string;
  obs_name: string;
  cloud_status: StorageStatusType;
  cloud_ready: boolean;
  image_type: string | null;
}

export interface FileLineage {
  roots: string[];
  nodes: Record<string, FileLineageNode>;
  edges: { from: string; to: string }[];
}

export interface SearchObject {
  canonized_name: string | null;
  first_alias: string | null;
  ra: number | null;
  dec: number | null;
}

export interface SearchTag {
  tag_name: string | null;
  tag_description: string | null;
  tag_color: string | null;
}

export interface SearchFilters {
  telescop?: string | null;
  date_obs_from?: string | null;
  date_obs_to?: string | null;
  imagetyp?: string | null;
  obstype?: string | null;
  object?: string | null;
  obs_name?: string | null;
  filter?: string[] | null;
  exptime_from?: string | null;
  exptime_to?: string | null;
  pi?: string | null;
  sciprog?: string | null;
  jd_from?: number | null;
  jd_to?: number | null;
  oca_jd_from?: string | null;
  oca_jd_to?: string | null;
  file_types?: string[] | null;
  tags?: string[] | null;
  cone_search?: {
    coordinates: string;
    arc_seconds: number;
    epoch?: string;
  } | null;
}

export type DownloadRequestTab = 'pending' | 'in_progress' | 'complete' | 'declined' | 'all';
export type DownloadRequestState = 'pending' | 'approved' | 'complete' | 'declined' | 'cancelled';

export interface DownloadRequestCounts {
  pending: number;
  in_progress: number;
  complete: number;
  declined: number;
  all: number;
}

export interface DownloadRequestFileCounts {
  total: number;
  in_cloud: number;
  in_flight: number;
  awaiting: number;
  not_at_hub: number;
  problem: number;
  declined: number;
  missing: number;
  awaiting_bytes: number;
}

export interface DownloadRequestRow {
  request_id: string;
  state: DownloadRequestState;
  legacy: boolean;
  owner: string;
  owner_full_name: string | null;
  owner_email: string | null;
  created_by: string;
  created_at: string;
  approved_by: string | null;
  approved_at: string | null;
  completed_at: string | null;
  declined_by: string | null;
  declined_at: string | null;
  obs_ids: string[];
  obs_names: string[];
  include_calibration: boolean;
  file_types: string[] | null;
  counts: DownloadRequestFileCounts;
  overlaps: string[];
}

export interface DownloadRequestFile {
  filename: string;
  obs_name: string | null;
  file_class: string | null;
  image_type: string | null;
  filesize: number | null;
  cloud_status: StorageStatusType | null;
  declined: boolean;
  approvable: boolean;
  held_by: string[];
}

export interface DownloadRequestDetail extends DownloadRequestRow {
  files: DownloadRequestFile[];
  events: { type: string; at: string; by: string | null }[];
}

export interface PaginationState {
  page: number;
  pageSize: number;
  total: number;
  /** The API stops counting at its cap (100,000) — `total` is then the cap, not the real count. */
  totalCapped?: boolean;
}

@Injectable({
  providedIn: 'root'
})
export class OcadbService {
  private readonly baseUrl = environment.apiBaseUrl;
  private readonly v2BaseUrl = environment.apiV2BaseUrl;

  loading = signal(false);
  isInitialLoad = signal(true);
  error = signal<string | null>(null);
  /** Non-error feedback shown next to the error box (e.g. "Request R-… created"). */
  notice = signal<string | null>(null);

  token = signal<string | null>(null);
  refreshToken = signal<string | null>(null);
  currentUser = signal<string | null>(null);
  // Not persisted to localStorage — refetched from /auth/me on every fresh session
  // (login or restore) so a demoted/promoted user's status is never trusted stale.
  isModerator = signal(false);
  hasPassword = signal(false);
  sessionExpiredUser = signal<string | null>(null);
  lastRequestInfo = signal('System initialized');
  isAuthenticated = computed(() => !!this.token());

  pagination = signal<PaginationState>({ page: 1, pageSize: 30, total: 0 });
  totalLabel = computed(() => {
    const { total, totalCapped } = this.pagination();
    return total.toLocaleString('en-US') + (totalCapped ? '+' : '');
  });

  viewerConf = signal<ViewerConf>(DEFAULT_VIEWER_CONF);

  constructor() {
    const savedToken = localStorage.getItem('ocadb_token');
    const savedRefresh = localStorage.getItem('ocadb_refresh_token');
    const savedUser = localStorage.getItem('ocadb_user');
    if (savedToken) {
      this.token.set(savedToken);
      this.refreshToken.set(savedRefresh);
      this.currentUser.set(savedUser);
      this.lastRequestInfo.set('Session restored from local storage');
      this.fetchMe();
    }
    const savedConf = localStorage.getItem('ocadb_viewer_conf');
    if (savedConf) {
      try { this.viewerConf.set({ ...DEFAULT_VIEWER_CONF, ...JSON.parse(savedConf) }); } catch {}
    }
  }

  clearError() {
    this.error.set(null);
  }

  clearNotice() {
    this.notice.set(null);
  }

  /** Tells the user what happens after Request files / Get downloader: which request was
   * made and where the "files ready" mail goes, or that everything is already in the cloud. */
  private announceDownloadRequest(requestId: string | null, state: string | null, notifyEmail: string | null) {
    if (!requestId) {
      this.notice.set('All selected files are already in the cloud and ready to download.');
      return;
    }
    const progress = state === 'pending'
      ? 'A moderator will approve the upload to the cloud.'
      : 'The files are on their way to the cloud.';
    const mail = notifyEmail
      ? `We'll email ${notifyEmail} when all files are ready to download.`
      : 'Ask a moderator to add your email address to be notified when the files are ready.';
    this.notice.set(`Request ${requestId} created. ${progress} ${mail}`);
  }

  /** Password login with an Araucaria ID or email. */
  async login(identifier: string, password: string, remember = false): Promise<boolean> {
    if (!this.startRequest(`Authenticating as ${identifier}...`)) return false;
    try {
      const params = new URLSearchParams();
      params.append('grant_type', 'password');
      params.append('username', identifier);
      params.append('password', password);
      if (remember) params.append('remember', 'true');

      const response = await fetch(`${this.baseUrl}/auth/token/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString()
      });

      if (!response.ok) {
        if (response.status === 401) throw new Error('Incorrect Araucaria ID, email or password.');
        if (response.status >= 500) throw new Error(`API server error (${response.status}). The backend may be starting up or misconfigured.`);
        throw new Error(await this.extractErrorMessage(response, `Login failed (${response.status})`));
      }
      await this.startSession(await response.json(), identifier);
      return true;
    } catch (e: any) {
      this.handleFetchError(e, 'Login');
      return false;
    }
  }

  /** Ask the API to email a login code. Succeeds whether or not the account exists. */
  async requestLoginCode(identifier: string, returnTo: string): Promise<boolean> {
    if (!this.startRequest('Requesting a login code...')) return false;
    try {
      const response = await fetch(`${this.baseUrl}/auth/code/request/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, return_to: returnTo })
      });
      if (!response.ok) throw new Error(await this.extractErrorMessage(response, `Could not request a code (${response.status})`));
      this.lastRequestInfo.set('Login code requested.');
      this.loading.set(false);
      return true;
    } catch (e: any) {
      this.handleFetchError(e, 'Login code');
      return false;
    }
  }

  async verifyLoginCode(identifier: string, code: string, remember = false): Promise<boolean> {
    if (!this.startRequest('Checking the login code...')) return false;
    try {
      const response = await fetch(`${this.baseUrl}/auth/code/verify/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, code, remember })
      });
      if (!response.ok) {
        if (response.status === 401) throw new Error('This code is wrong or has expired.');
        if (response.status === 429) throw new Error('Too many attempts. Please try again later.');
        throw new Error(await this.extractErrorMessage(response, `Login failed (${response.status})`));
      }
      await this.startSession(await response.json(), identifier);
      return true;
    } catch (e: any) {
      this.handleFetchError(e, 'Login code');
      return false;
    }
  }

  /** Set or change the password. Other sessions are logged out; this one stays. Returns an error message or null. */
  async changePassword(currentPassword: string | null, newPassword: string): Promise<string | null> {
    try {
      const response = await this.authenticatedFetch(`${this.baseUrl}/auth/password/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
          keep_refresh_token: localStorage.getItem('ocadb_refresh_token') ?? this.refreshToken()
        })
      });
      if (response.status === 422) return 'The new password must be 8 to 128 characters long.';
      if (!response.ok) return await this.extractErrorMessage(response, `Could not save the password (${response.status})`);
      this.hasPassword.set(true);
      return null;
    } catch {
      return `Cannot reach the API server at ${this.baseUrl}.`;
    }
  }

  private startRequest(info: string): boolean {
    this.loading.set(true);
    this.error.set(null);
    this.lastRequestInfo.set(info);
    if (!navigator.onLine) {
      this.error.set('No Internet connection. Please check your network settings.');
      this.loading.set(false);
      return false;
    }
    return true;
  }

  private async startSession(data: any, identifier: string): Promise<void> {
    if (!data.access_token) throw new Error('Invalid server response: no access token.');
    this.token.set(data.access_token);
    this.refreshToken.set(data.refresh_token ?? null);
    this.currentUser.set(identifier);
    this.sessionExpiredUser.set(null);
    localStorage.setItem('ocadb_token', data.access_token);
    if (data.refresh_token) localStorage.setItem('ocadb_refresh_token', data.refresh_token);
    localStorage.setItem('ocadb_user', identifier);
    this.lastRequestInfo.set('Login successful.');
    this.loading.set(false);
    this.fetchViewerConf();
    // Replaces the typed identifier (possibly an email) with the Araucaria ID.
    await this.fetchMe();
  }

  private async fetchMe(): Promise<void> {
    try {
      const response = await this.authenticatedFetch(`${this.baseUrl}/auth/me/`);
      if (!response.ok) { this.isModerator.set(false); return; }
      const data = await response.json();
      this.isModerator.set(!!data.moderator);
      this.hasPassword.set(!!data.has_password);
      if (data.username) {
        this.currentUser.set(data.username);
        localStorage.setItem('ocadb_user', data.username);
      }
    } catch {
      this.isModerator.set(false);
    }
  }

  logout() {
    // Revoke server-side too, otherwise a remembered device's token stays valid for 90 days.
    const rt = localStorage.getItem('ocadb_refresh_token') ?? this.refreshToken();
    if (rt) {
      fetch(`${this.baseUrl}/auth/logout/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: rt }),
        keepalive: true
      }).catch(() => {});
    }
    this.token.set(null);
    this.refreshToken.set(null);
    this.currentUser.set(null);
    this.isModerator.set(false);
    this.hasPassword.set(false);
    localStorage.removeItem('ocadb_token');
    localStorage.removeItem('ocadb_refresh_token');
    localStorage.removeItem('ocadb_user');
    localStorage.removeItem('ocadb_viewer_conf');
    this.viewerConf.set(DEFAULT_VIEWER_CONF);
    this.error.set(null);
    this.lastRequestInfo.set('User logged out');
  }

  private async authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
    const response = await fetch(url, { ...init, headers: this.authHeaders() });
    if (response.status !== 401 && response.status !== 403) return response;
    const refreshed = await this.tryRefresh();
    if (refreshed) return fetch(url, { ...init, headers: this.authHeaders() });
    this.sessionExpiredUser.set(this.currentUser());
    this.logout();
    return response;
  }

  private _refreshPromise: Promise<boolean> | null = null;

  private tryRefresh(): Promise<boolean> {
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = this._doRefresh().finally(() => { this._refreshPromise = null; });
    return this._refreshPromise;
  }

  // Another tab may have rotated the refresh token already; the old one is then
  // revoked, so take over that tab's tokens instead of failing.
  private adoptTokensFromOtherTab(): boolean {
    const storedToken = localStorage.getItem('ocadb_token');
    const storedRefresh = localStorage.getItem('ocadb_refresh_token');
    if (!storedToken || storedToken === this.token()) return false;
    this.token.set(storedToken);
    this.refreshToken.set(storedRefresh);
    return true;
  }

  private async _doRefresh(): Promise<boolean> {
    if (this.adoptTokensFromOtherTab()) return true;
    const rt = this.refreshToken();
    if (!rt) return false;
    try {
      const res = await fetch(`${this.baseUrl}/auth/refresh/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: rt })
      });
      if (!res.ok) return this.adoptTokensFromOtherTab();
      const data = await res.json();
      this.token.set(data.access_token);
      this.refreshToken.set(data.refresh_token ?? null);
      localStorage.setItem('ocadb_token', data.access_token);
      if (data.refresh_token) localStorage.setItem('ocadb_refresh_token', data.refresh_token);
      return true;
    } catch {
      return false;
    }
  }

  async searchObservations(filters: SearchFilters, page?: number, sortExpr?: Record<string, 1 | -1> | null): Promise<Observation[]> {
    if (!this.token()) {
      this.error.set('You must be logged in to search.');
      return [];
    }

    if (!navigator.onLine) {
      this.error.set('No Internet connection.');
      return [];
    }

    this.loading.set(true);
    this.error.set(null);

    try {
      const pag = this.pagination();
      const currentPage = page ?? pag.page;
      const body: Record<string, any> = {};

      if (filters.telescop) body.telescop = filters.telescop;
      if (filters.date_obs_from) body.date_obs_from = filters.date_obs_from;
      if (filters.date_obs_to) body.date_obs_to = filters.date_obs_to;
      if (filters.imagetyp) body.imagetyp = filters.imagetyp;
      if (filters.obstype) body.obstype = filters.obstype;
      if (filters.object) body.object = filters.object;
      if (filters.filter && filters.filter.length > 0) body.filter = filters.filter;
      if (filters.exptime_from) body.exptime_from = filters.exptime_from;
      if (filters.exptime_to) body.exptime_to = filters.exptime_to;
      if (filters.pi) body.pi = filters.pi;
      if (filters.sciprog) body.sciprog = filters.sciprog;
      if (filters.oca_jd_from) body.oca_jd_from = Number(filters.oca_jd_from);
      if (filters.oca_jd_to) body.oca_jd_to = Number(filters.oca_jd_to);
      if (filters.tags && filters.tags.length > 0) body.tags = filters.tags;
      if (filters.cone_search) body.cone_search = filters.cone_search;
      if (sortExpr) body.sort_expr = sortExpr;

      const url = `${this.v2BaseUrl}/observations/search?page=${currentPage}&page_size=${pag.pageSize}`;
      this.lastRequestInfo.set(`POST /api/v2/observations/search (page ${currentPage})`);

      const response = await this.authenticatedFetch(url, {
        method: 'POST',
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new Error('Session expired. Please login again.');
        }
        if (response.status === 404) {
          this.lastRequestInfo.set('No results found');
          this.loading.set(false);
          this.pagination.update(p => ({ ...p, total: 0, totalCapped: false, page: 1 }));
          return [];
        }
        if (response.status === 422) {
          const err = await response.json();
          throw new Error(`Invalid search: ${JSON.stringify(err.detail)}`);
        }
        if (response.status >= 500) {
          throw new Error(`API server error (${response.status}). The backend may be starting up or misconfigured.`);
        }
        throw new Error(`API Error: ${response.status} ${response.statusText}`);
      }

      const result: { data: Observation[]; metadata: { total_count: number; total_capped?: boolean }[] } = await response.json();
      const total = result.metadata?.[0]?.total_count ?? 0;
      const totalCapped = result.metadata?.[0]?.total_capped ?? false;
      this.pagination.update(p => ({ ...p, total, totalCapped, page: currentPage }));
      this.lastRequestInfo.set(`Loaded ${result.data.length} of ${this.totalLabel()} observations (page ${currentPage})`);
      this.loading.set(false);
      return result.data ?? [];
    } catch (e: any) {
      this.handleFetchError(e, 'Search');
      return [];
    }
  }

  async fetchValuesList(field: 'telescop' | 'imagetyp' | 'obstype' | 'pi' | 'object' | 'sciprog'): Promise<string[]> {
    if (!this.token()) return [];
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/${field}`);
      if (!response.ok) return [];
      return await response.json();
    } catch {
      return [];
    }
  }

  async fetchSearchObjects(): Promise<SearchObject[]> {
    if (!this.token()) return [];
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/search_object`);
      if (!response.ok) return [];
      return await response.json();
    } catch {
      return [];
    }
  }

  async fetchSearchTags(): Promise<SearchTag[]> {
    if (!this.token()) return [];
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/tags`);
      if (!response.ok) return [];
      return await response.json();
    } catch {
      return [];
    }
  }

  async createSearchTag(tagName: string, tagDescription: string, tagColor: string): Promise<SearchTag | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: tagName, tag_description: tagDescription, tag_color: tagColor }),
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async updateSearchTag(currentName: string, updates: { tag_name?: string; tag_description?: string; tag_color?: string }): Promise<SearchTag | { error: string } | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/tags/${encodeURIComponent(currentName)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      if (!response.ok) return { error: await this.extractErrorMessage(response, `Failed to update tag (${response.status})`) };
      return await response.json();
    } catch {
      return null;
    }
  }

  async deleteSearchTag(tagName: string): Promise<{ observations_updated: number } | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/tags/${encodeURIComponent(tagName)}`, {
        method: 'DELETE',
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async addObsTag(obsId: string, tagName: string): Promise<string[] | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/${obsId}/obs-tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: tagName }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return data.obs_tags;
    } catch {
      return null;
    }
  }

  async bulkTagObservations(obsIds: string[], tagsToAdd: string[], tagsToRemove: string[]): Promise<boolean> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/bulk-tag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ obs_ids: obsIds, tags_to_add: tagsToAdd, tags_to_remove: tagsToRemove }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  // ── Download requests (moderator view) ──────────────────────────────────────

  /** Pending download requests, for the moderator's top-bar badge. */
  pendingDownloadRequests = signal(0);

  async refreshDownloadRequestCounts(): Promise<DownloadRequestCounts | null> {
    if (!this.isModerator()) return null;
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/downloads/requests/counts`);
      if (!response.ok) return null;
      const counts: DownloadRequestCounts = await response.json();
      this.pendingDownloadRequests.set(counts.pending ?? 0);
      return counts;
    } catch {
      return null;
    }
  }

  async listDownloadRequests(tab: DownloadRequestTab): Promise<DownloadRequestRow[] | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/downloads/requests?tab=${tab}`);
      if (!response.ok) {
        this.error.set(await this.extractErrorMessage(response, `Loading download requests failed (${response.status})`));
        return null;
      }
      return (await response.json()).requests;
    } catch (e: any) {
      this.handleFetchError(e, 'Download requests');
      return null;
    }
  }

  async getDownloadRequest(requestId: string): Promise<DownloadRequestDetail | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/downloads/requests/${encodeURIComponent(requestId)}`);
      if (!response.ok) {
        this.error.set(await this.extractErrorMessage(response, `Loading ${requestId} failed (${response.status})`));
        return null;
      }
      return await response.json();
    } catch (e: any) {
      this.handleFetchError(e, 'Download request');
      return null;
    }
  }

  /** filenames: files to queue for upload; undefined = every file awaiting approval. */
  async approveDownloadRequest(requestId: string, filenames?: string[]): Promise<DownloadRequestDetail | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/downloads/requests/${encodeURIComponent(requestId)}/approve`, {
        method: 'POST',
        body: JSON.stringify(filenames ? { filenames } : {}),
      });
      if (!response.ok) {
        this.error.set(await this.extractErrorMessage(response, `Approving ${requestId} failed (${response.status})`));
        return null;
      }
      return await response.json();
    } catch (e: any) {
      this.handleFetchError(e, 'Approve request');
      return null;
    }
  }

  /** Downloads the downloader script of one request (the "files ready" mail links here). */
  async downloadRequestScript(requestId: string): Promise<boolean> {
    this.notice.set(null);
    try {
      const response = await this.authenticatedFetch(
        `${this.v2BaseUrl}/downloads/requests/${encodeURIComponent(requestId)}/script`);
      if (!response.ok) {
        this.error.set(response.status === 404
          ? `Download request ${requestId} was not found, or it belongs to another user.`
          : await this.extractErrorMessage(response, `Downloader for ${requestId} failed (${response.status})`));
        return false;
      }
      const state = response.headers.get('X-Download-Request-State');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `download_${requestId}.sh`;
      a.click();
      URL.revokeObjectURL(url);
      this.notice.set(state === 'complete'
        ? `Downloader for request ${requestId} saved. Run it where you want the files.`
        : `Downloader for request ${requestId} saved, but not all of its files are in the cloud yet; missing ones will fail until they are.`);
      return true;
    } catch (e: any) {
      this.handleFetchError(e, 'Request downloader');
      return false;
    }
  }

  async bulkDeclineDownloadRequests(requestIds: string[], reason?: string): Promise<{ declined: string[]; skipped: string[] } | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/downloads/requests/decline`, {
        method: 'POST',
        body: JSON.stringify({ request_ids: requestIds, ...(reason ? { reason } : {}) }),
      });
      if (!response.ok) {
        this.error.set(await this.extractErrorMessage(response, `Declining requests failed (${response.status})`));
        return null;
      }
      return await response.json();
    } catch (e: any) {
      this.handleFetchError(e, 'Decline requests');
      return null;
    }
  }

  async bulkApproveDownloadRequests(requestIds: string[]): Promise<{ approved: string[]; skipped: string[] } | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/downloads/requests/approve`, {
        method: 'POST',
        body: JSON.stringify({ request_ids: requestIds }),
      });
      if (!response.ok) {
        this.error.set(await this.extractErrorMessage(response, `Approving requests failed (${response.status})`));
        return null;
      }
      return await response.json();
    } catch (e: any) {
      this.handleFetchError(e, 'Approve requests');
      return null;
    }
  }

  async requestFiles(ids: string[], includeCalibration = false, fileTypes?: string[]): Promise<number | null> {
    this.notice.set(null);
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/request-files`, {
        method: 'POST',
        body: JSON.stringify({
          obs_ids: ids,
          include_calibration: includeCalibration,
          ...(fileTypes ? { file_types: fileTypes } : {})
        })
      });
      if (!response.ok) {
        const msg = await this.extractErrorMessage(response, `Request files failed (${response.status})`);
        this.error.set(msg);
        return null;
      }
      const data = await response.json();
      this.announceDownloadRequest(data.request_id ?? null, data.request_state ?? null, data.notify_email ?? null);
      if (data.request_id) this.refreshDownloadRequestCounts();
      return data.requested_count ?? 0;
    } catch (e: any) {
      this.handleFetchError(e, 'Request files');
      return null;
    }
  }

  async removeObsTag(obsId: string, tagName: string): Promise<string[] | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/${obsId}/obs-tags`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: tagName }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return data.obs_tags;
    } catch {
      return null;
    }
  }

  async fetchPresignedUrl(filename: string, expiresIn?: number): Promise<string | null> {
    try {
      let url = `${this.v2BaseUrl}/files/by-filename/${encodeURIComponent(filename)}/plainurl`;
      if (expiresIn != null) url += `?expires_in=${expiresIn}`;
      const response = await this.authenticatedFetch(url);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async downloadScript(ids: string[], username?: string, includeCalibration = false, fileTypes?: string[]): Promise<void> {
    this.notice.set(null);
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/download-script`, {
        method: 'POST',
        body: JSON.stringify({
          obs_ids: ids,
          ...(username ? { username } : {}),
          include_calibration: includeCalibration,
          ...(fileTypes ? { file_types: fileTypes } : {})
        })
      });
      if (!response.ok) {
        const msg = await this.extractErrorMessage(response, `Download script failed (${response.status})`);
        this.error.set(msg);
        return;
      }
      // Only a request id means some files still have to reach the cloud; without one
      // everything is there already and the script can fetch it all right away.
      const requestId = response.headers.get('X-Download-Request-Id');
      if (requestId) {
        this.announceDownloadRequest(requestId, response.headers.get('X-Download-Request-State'),
          response.headers.get('X-Download-Request-Notify-Email'));
        this.refreshDownloadRequestCounts();
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'download.sh';
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      this.handleFetchError(e, 'Download script');
    }
  }

  async exportFilepaths(ids: string[], includeCalibration = false, fileTypes?: string[]): Promise<void> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/export-filepaths`, {
        method: 'POST',
        body: JSON.stringify({
          obs_ids: ids,
          include_calibration: includeCalibration,
          ...(fileTypes ? { file_types: fileTypes } : {})
        })
      });
      if (!response.ok) {
        const msg = await this.extractErrorMessage(response, `Filepaths export failed (${response.status})`);
        this.error.set(msg);
        return;
      }
      const disposition = response.headers.get('Content-Disposition') ?? '';
      const filenameMatch = disposition.match(/filename="?([^"]+)"?/);
      const filename = filenameMatch?.[1] ?? `OCADB_FilePaths_export_${new Date().toISOString().replace(/[:.]/g, '')}.txt`;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      this.handleFetchError(e, 'Filepaths export');
    }
  }

  async exportTabularData(ids: string[], format: 'ecsv' | 'fixed_width' = 'ecsv', coordFormat: 'deg' | 'sexagesimal' = 'deg'): Promise<void> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/export-table`, {
        method: 'POST',
        body: JSON.stringify({ obs_ids: ids, format, coord_format: coordFormat })
      });
      if (!response.ok) {
        const msg = await this.extractErrorMessage(response, `Tabular export failed (${response.status})`);
        this.error.set(msg);
        return;
      }
      const disposition = response.headers.get('Content-Disposition') ?? '';
      const filenameMatch = disposition.match(/filename="?([^"]+)"?/);
      const filename = filenameMatch?.[1] ?? `OCADB_Observations_${new Date().toISOString().replace(/[:.]/g, '')}.txt`;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      this.handleFetchError(e, 'Tabular export');
    }
  }

  async fetchObjectCoordinates(objectName: string): Promise<{ra: number, dec: number} | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/search?page=1&page_size=1`, {
        method: 'POST',
        body: JSON.stringify({ object: objectName })
      });
      if (!response.ok) return null;
      const result = await response.json();
      const obs = result.data?.[0];
      const ra = obs?.fits_header?.['RA'];
      const dec = obs?.fits_header?.['DEC'];
      if (ra == null || dec == null) return null;
      return { ra: Number(ra), dec: Number(dec) };
    } catch {
      return null;
    }
  }

  async fetchObservationByName(name: string): Promise<Observation | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/by-observation-name/${encodeURIComponent(name)}/`);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async fetchObservationById(id: string): Promise<Observation | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/${id}/`);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async fetchFileLineage(id: string): Promise<FileLineage | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/${id}/file-lineage`);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async fetchViewerConf(): Promise<void> {
    try {
      const response = await this.authenticatedFetch(`${this.baseUrl}/auth/user/viewer_conf`);
      if (!response.ok) return;
      const conf: ViewerConf = { ...DEFAULT_VIEWER_CONF, ...await response.json() };
      this.viewerConf.set(conf);
      localStorage.setItem('ocadb_viewer_conf', JSON.stringify(conf));
    } catch {}
  }

  async saveViewerConf(conf: ViewerConf): Promise<void> {
    this.viewerConf.set(conf);
    localStorage.setItem('ocadb_viewer_conf', JSON.stringify(conf));
    try {
      await this.authenticatedFetch(`${this.baseUrl}/auth/user/viewer_conf`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(conf),
      });
    } catch {}
  }

  async fetchFileByFilename(filename: string): Promise<FitsFile | null> {
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/files/by-filename/${encodeURIComponent(filename)}/`);
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async fetchFileStatuses(filenames: string[]): Promise<Record<string, StorageStatus> | null> {
    if (!filenames.length) return {};
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/files/file-status/list`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(filenames),
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async fetchTelescopeFilters(telescope: string): Promise<string[]> {
    if (!this.token() || !telescope) return [];
    try {
      const response = await this.authenticatedFetch(`${this.v2BaseUrl}/observations/values/${telescope}/filter`);
      if (!response.ok) return [];
      return await response.json();
    } catch {
      return [];
    }
  }

  private authHeaders(): HeadersInit {
    return {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${this.token()}`
    };
  }

  private async extractErrorMessage(response: Response, fallback: string): Promise<string> {
    try {
      const errData = await response.json();
      if (errData.detail) {
        return Array.isArray(errData.detail)
          ? errData.detail.map((e: any) => e.msg || JSON.stringify(e)).join(', ')
          : errData.detail;
      }
    } catch { /* ignore parse errors */ }
    return fallback;
  }

  private handleFetchError(e: any, context: string) {
    let msg = e.message;
    if (msg === 'Failed to fetch' || msg?.includes('NetworkError') || msg?.includes('ECONNREFUSED')) {
      msg = `Cannot reach the API server at ${this.baseUrl}. Is the backend running?`;
    }
    this.error.set(msg);
    this.lastRequestInfo.set(`${context} error: ${msg}`);
    this.loading.set(false);
  }
}
