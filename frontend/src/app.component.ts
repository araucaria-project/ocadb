import { Component, signal, computed, inject, OnInit, ElementRef, ViewChild, effect, untracked, WritableSignal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { OcadbService, Observation, SearchFilters, SearchObject, SearchTag, FitsFile, StorageStatusType, StorageStatus, ViewerConf, DEFAULT_VIEWER_CONF, FileLineage } from './services/ocadb.service';
import { FlatpickrDirective } from './flatpickr.directive';
import { InfoIconComponent } from './info-icon.component';
import { LoginComponent } from './login.component';
import { DownloadRequestsComponent } from './download-requests.component';
import { LoginLink, consumeLoginLink } from './login-link';
import { consumeRequestLink } from './request-link';
import { lastIdentifier, rememberLoginMethod } from './login-methods';
import { buildSearchParams, parseSearchParams, UrlSearchState, UrlViewState } from './url-state';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';

cytoscape.use(fcose);

// Node fill/border/text per file_class, for the Cytoscape canvas (Tailwind classes
// used elsewhere in the app aren't usable on <canvas>-rendered elements).
const LINEAGE_NODE_COLORS: Record<string, { bg: string; border: string; text: string }> = {
  raw: { bg: '#451a03', border: '#d97706', text: '#fbbf24' },
  zdf: { bg: '#022c22', border: '#059669', text: '#34d399' },
  master: { bg: '#082f49', border: '#0284c7', text: '#38bdf8' },
  default: { bg: '#1f253d', border: '#475569', text: '#94a3b8' },
};

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, FlatpickrDirective, InfoIconComponent, LoginComponent, DownloadRequestsComponent],
  templateUrl: './app.component.html'
})
export class AppComponent implements OnInit {
  ocadbService = inject(OcadbService);
  private _lastCalibrationKey: string | null = null;
  private calibrationRefreshTick = signal(0);
  private _lastCalibrationRefreshTick = 0;
  private _lastSourceKey: string | null = null;
  private _coneObjectKey: string | null = null;

  /** Login link from a code email, handed to the login screen. */
  pendingLoginLink = signal<LoginLink | null>(null);

  passwordDialogOpen = signal(false);
  passwordForm = { current: '', next: '', confirm: '' };
  passwordError = signal<string | null>(null);
  passwordSaving = signal(false);
  passwordSaved = signal(false);

  displayedObservations = signal<Observation[]>([]);
  filesLoading = signal(false);
  calibrationFiles = signal<FitsFile[]>([]);
  calibrationMissingFiles = signal<string[]>([]);
  calibrationFilesLoading = signal(false);
  sourceFiles = signal<FitsFile[]>([]);
  sourceMissingFiles = signal<string[]>([]);
  sourceFilesLoading = signal(false);
  fileHistory = signal<FitsFile[]>([]);
  hasSearched = signal(false);
  selectedFile = signal<FitsFile | null>(null);
  downloadingFile = signal(false);
  shareFile = signal<FitsFile | null>(null);
  shareUrl = signal<string | null>(null);
  shareExpiry = signal<number>(3600);
  shareLoading = signal(false);
  shareCopied = signal(false);
  selectedMetadata = signal<{ obs_name: string; metadata: Record<string, any> } | null>(null);
  /** Set when a shared URL's ?obs=<name> doesn't resolve to any observation — surfaced
   * as a small dialog rather than silently falling back to the plain default search, so
   * a stale/typo'd link doesn't look like it just did nothing. */
  observationNotFoundName = signal<string | null>(null);
  selectedMetadataHtml = computed(() => {
    const m = this.selectedMetadata();
    return m ? this.formatJsonHtml(m.metadata) : null;
  });
  selectedObservation = signal<Observation | null>(null);
  selectedLineage = signal<FileLineage | null>(null);
  lineageLoading = signal(false);
  showFilters = signal(true);
  selectedObsIds = signal<Set<string>>(new Set());
  selectionPageMap = signal<Map<string, number>>(new Map());

  hasSelectionOnPrevPages = computed(() => {
    const currentPage = this.ocadbService.pagination().page;
    const selected = this.selectedObsIds();
    return [...this.selectionPageMap().entries()].some(([id, page]) => selected.has(id) && page < currentPage);
  });
  hasSelectionOnNextPages = computed(() => {
    const currentPage = this.ocadbService.pagination().page;
    const selected = this.selectedObsIds();
    return [...this.selectionPageMap().entries()].some(([id, page]) => selected.has(id) && page > currentPage);
  });
  scriptLoading = signal(false);
  filepathsLoading = signal(false);
  tabularExportLoading = signal(false);
  showDownloadDialog = signal(false);
  sortExpr = signal<{ col: string; dir: 1 | -1 } | null>(null);
  readonly DOWNLOAD_MODES = [
    { value: 'script', label: 'Downloader script' },
    { value: 'table', label: 'Tabular Observation Data' },
    { value: 'filepaths', label: 'Filepaths Export' },
  ] as const;
  downloadMode = signal<'script' | 'table' | 'filepaths'>('script');
  readonly TABULAR_EXPORT_FORMATS = [
    { value: 'ecsv', label: 'ECSV' },
    { value: 'fixed_width', label: 'Fixed width' },
  ] as const;
  tabularExportFormat = signal<'ecsv' | 'fixed_width'>('ecsv');
  downloadForCurrentUser = signal(true);
  downloadCustomUsername = signal('');
  downloadIncludeCalibration = signal(false);
  /** "Science" — the observation's own direct Files, filtered by file_class. */
  readonly DOWNLOAD_FILE_TYPES = ['zdf', 'raw', 'other'] as const;
  /** Checked when a dialog opens; 'other' (e.g. a master frame that is the observation's
   * own file) only on request. */
  readonly DEFAULT_DOWNLOAD_FILE_TYPES = ['zdf', 'raw'] as const;
  /** "Calibration" — Source Files, filtered by filename since calibration frames are
   * frequently stored with file_class='raw' regardless of their actual role. Each group
   * below (raw calibration / master calibration) gets its own tri-state parent checkbox. */
  readonly RAW_CALIB_SUB_TYPES = ['flat', 'zero', 'dark'] as const;
  readonly MASTER_SUB_TYPES = ['master_flat', 'master_dark', 'master_zero'] as const;
  readonly UNKNOWN_CALIB_TYPE = 'unknown';
  readonly DOWNLOAD_CALIB_TYPES = new Set<string>([...this.RAW_CALIB_SUB_TYPES, ...this.MASTER_SUB_TYPES, this.UNKNOWN_CALIB_TYPE]);
  downloadFileTypes = signal<Set<string>>(new Set(this.DEFAULT_DOWNLOAD_FILE_TYPES));

  /** Request Files dialog — same file-type constants/tri-state group logic as the
   * Download dialog above, just its own independent selection state. */
  showRequestFilesDialog = signal(false);
  requestFilesLoading = signal(false);
  requestFilesIncludeCalibration = signal(false);
  requestFilesTypes = signal<Set<string>>(new Set(this.DEFAULT_DOWNLOAD_FILE_TYPES));

  /** 'all'/'none'/'some' — drives a calibration group's parent checkbox
   * checked/unchecked/indeterminate look. `target` lets both the Download and Request
   * Files dialogs share this logic against their own independent selection signal. */
  groupState(types: readonly string[], target: WritableSignal<Set<string>> = this.downloadFileTypes): 'all' | 'none' | 'some' {
    const set = target();
    const checkedCount = types.filter(t => set.has(t)).length;
    if (checkedCount === 0) return 'none';
    return checkedCount === types.length ? 'all' : 'some';
  }

  /** Clicking a group's parent checkbox checks all its sub-types if any are currently
   * unchecked, or clears all of them if they're all already checked. */
  toggleGroup(types: readonly string[], target: WritableSignal<Set<string>> = this.downloadFileTypes) {
    target.update(set => {
      const next = new Set(set);
      const allChecked = types.every(t => next.has(t));
      for (const t of types) {
        allChecked ? next.delete(t) : next.add(t);
      }
      return next;
    });
  }
  editingPage = signal(false);
  pageInputValue = signal('');
  @ViewChild('pageInput') pageInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('tableScrollContainer') tableScrollContainer?: ElementRef<HTMLElement>;
  @ViewChild('obsTagInput') obsTagInputRef?: ElementRef<HTMLInputElement>;

  hasSelectionAbove = signal(false);
  hasSelectionBelow = signal(false);

  filters = signal<SearchFilters>({});
  telescopeDropdownOpen = signal(false);
  telescopeHighlightedIndex = signal(-1);
  obsTypeDropdownOpen = signal(false);
  obsTypeHighlightedIndex = signal(-1);
  imageTypDropdownOpen = signal(false);
  imageTypHighlightedIndex = signal(-1);
  objectDropdownOpen = signal(false);
  objectQuery = signal('');
  objectHighlightedIndex = signal(-1);
  coneSearchExpanded = signal(false);
  piDropdownOpen = signal(false);
  piQuery = signal('');
  piHighlightedIndex = signal(-1);
  sciprogDropdownOpen = signal(false);
  sciprogQuery = signal('');
  sciprogHighlightedIndex = signal(-1);
  filterDropdownOpen = signal(false);
  filterQuery = signal('');
  filterHighlightedIndex = signal(-1);
  dateRangeMode = signal<'date' | 'oca_jd'>('date');
  obsNameFocused = signal(false);
  otherFieldsFocused = signal(false);

  coneCoordinates = signal<string>('');
  coneRadius = signal<number>(60);
  coneEpoch = signal('2000.0');
  coneSearchError = signal<string | null>(null);

  // Available values for dropdowns (loaded from API)
  telescopes = signal<string[]>([]);
  imageTypes = signal<string[]>([]);
  obsTypes = signal<string[]>([]);
  availableFilters = signal<string[]>([]);
  filteredImageTypes = computed(() => this.imageTypes().filter(t => t.toLowerCase() !== 'science'));
  filteredAvailableFilters = computed(() => {
    const q = this.filterQuery().toLowerCase();
    const nonEmpty = this.availableFilters().filter(f => f.trim());
    if (!q) return nonEmpty;
    return nonEmpty.filter(f => f.toLowerCase().includes(q));
  });
  objects = signal<SearchObject[]>([]);
  filteredObjects = computed(() => {
    const q = this.objectQuery().toLowerCase().replace(/[-_.\s]/g, '');
    if (!q) return this.objects();
    return this.objects().filter(o => (o.canonized_name ?? '').includes(q));
  });
  sciprogs = signal<string[]>([]);
  filteredSciprogs = computed(() => {
    const q = this.sciprogQuery().toLowerCase().replace(/[-_.\s]/g, '');
    const nonEmpty = this.sciprogs().filter(s => s.trim());
    if (!q) return nonEmpty;
    return nonEmpty.filter(s => s.toLowerCase().replace(/[-_.\s]/g, '').includes(q));
  });
  pis = signal<string[]>([]);
  filteredPis = computed(() => {
    const q = this.piQuery().toLowerCase().replace(/[-_.\s]/g, '');
    const nonEmpty = this.pis().filter(p => p.trim());
    if (!q) return nonEmpty;
    return nonEmpty.filter(p => p.toLowerCase().replace(/[-_.\s]/g, '').includes(q));
  });

  constructor() {
    this.handleLoginLink();

    // Runs after any login (password, code, link, or another tab), not on startup
    // (ngOnInit covers that). Not an output of <app-login>: it is destroyed as soon
    // as the token is set, before its login call returns.
    let wasAuthenticated = this.ocadbService.isAuthenticated();
    effect(() => {
      const authenticated = this.ocadbService.isAuthenticated();
      if (authenticated && !wasAuthenticated) untracked(() => this.onLoggedIn());
      wasAuthenticated = authenticated;
    });

    // Moderators: keep the Download requests badge current.
    effect((onCleanup) => {
      if (!this.ocadbService.isAuthenticated() || !this.ocadbService.isModerator()) {
        untracked(() => this.ocadbService.pendingDownloadRequests.set(0));
        return;
      }
      untracked(() => this.ocadbService.refreshDownloadRequestCounts());
      const intervalId = setInterval(() => this.ocadbService.refreshDownloadRequestCounts(), 60000);
      onCleanup(() => clearInterval(intervalId));
    });

    effect((onCleanup) => {
      const obs = this.selectedObservation();
      if (!obs?._id) return;

      const intervalId = setInterval(() => this.refreshSelectedObservation(obs._id!), 10000);

      onCleanup(() => clearInterval(intervalId));
    });

    effect((onCleanup) => {
      const obs = this.selectedObservation();
      // openObservation() first sets a partial observation (from the list, files
      // unresolved) then replaces it once the full fetch resolves. Skip the partial
      // pass entirely — acting on it would read an empty files list as "no source
      // files" before the real one has even been fetched.
      if (this.filesLoading()) return;
      const obsFilenames = new Set(obs?.files.map(f => f.filename) ?? []);
      const names = [...new Set(
        (obs?.files.flatMap(f => f.source_filenames ?? []) ?? []).filter(n => !obsFilenames.has(n))
      )];
      const key = names.slice().sort().join('\0');

      const keyChanged = key !== this._lastCalibrationKey;
      this._lastCalibrationKey = key;
      // Bumped by refreshModalFileStatuses() to re-fetch now instead of on the next poll.
      const refreshTick = this.calibrationRefreshTick();
      const refreshRequested = refreshTick !== this._lastCalibrationRefreshTick;
      this._lastCalibrationRefreshTick = refreshTick;

      if (!names.length) {
        this.calibrationFiles.set([]);
        this.calibrationMissingFiles.set([]);
        this.calibrationFilesLoading.set(false);
        return;
      }

      const fetchKey = key;
      const doFetch = (showLoading: boolean) => {
        if (showLoading) {
          this.calibrationFilesLoading.set(true);
          this.calibrationFiles.set([]);
          this.calibrationMissingFiles.set([]);
        }
        Promise.all(names.map(n => this.ocadbService.fetchFileByFilename(n).then(f => ({ name: n, file: f }))))
          .then(results => {
            if (this._lastCalibrationKey !== fetchKey) return;
            this.calibrationFiles.set(results.filter(r => r.file !== null).map(r => r.file!));
            this.calibrationMissingFiles.set(results.filter(r => r.file === null).map(r => r.name));
            this.calibrationFilesLoading.set(false);
          });
      };

      if (keyChanged) doFetch(true);
      else if (refreshRequested) doFetch(false);
      const intervalId = setInterval(() => doFetch(false), 10000);
      onCleanup(() => clearInterval(intervalId));
    });

    effect((onCleanup) => {
      const file = this.selectedFile();
      if (!file?.filename) return;

      const intervalId = setInterval(async () => {
        const fresh = await this.ocadbService.fetchFileByFilename(file.filename);
        if (!fresh) return;
        if (this.selectedFile()?.filename !== file.filename) return;
        this.selectedFile.set(fresh);
        this.displayedObservations.update(list =>
          list.map(obs => ({
            ...obs,
            files: obs.files.map(f => f._id === fresh._id ? fresh : f)
          }))
        );
      }, 10000);

      onCleanup(() => clearInterval(intervalId));
    });

    effect((onCleanup) => {
      const file = this.selectedFile();
      const names = [...new Set(file?.source_filenames ?? [])];
      const key = names.slice().sort().join('\0');

      const keyChanged = key !== this._lastSourceKey;
      this._lastSourceKey = key;

      if (!names.length) {
        this.sourceFiles.set([]);
        this.sourceMissingFiles.set([]);
        this.sourceFilesLoading.set(false);
        return;
      }

      const fetchKey = key;
      const doFetch = (showLoading: boolean) => {
        if (showLoading) this.sourceFilesLoading.set(true);
        Promise.all(names.map(n => this.ocadbService.fetchFileByFilename(n).then(f => ({ name: n, file: f }))))
          .then(results => {
            if (this._lastSourceKey !== fetchKey) return;
            this.sourceFiles.set(results.filter(r => r.file !== null).map(r => r.file!));
            this.sourceMissingFiles.set(results.filter(r => r.file === null).map(r => r.name));
            this.sourceFilesLoading.set(false);
          });
      };

      if (keyChanged) doFetch(true);
      const intervalId = setInterval(() => doFetch(false), 10000);
      onCleanup(() => clearInterval(intervalId));
    });

    effect(() => {
      this.selectedObsIds();
      this.displayedObservations();
      setTimeout(() => this.updateSelectionIndicators(), 0);
    });
  }

  scrollToNearestSelectionAbove() {
    const container = this.tableScrollContainer?.nativeElement;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    let nearest: Element | null = null;
    let nearestBottom = -Infinity;
    for (const id of this.selectedObsIds()) {
      const td = container.querySelector(`td[data-obs-id="${id}"]`);
      if (!td) continue;
      const tr = td.closest('tr')!;
      const rowRect = tr.getBoundingClientRect();
      if (rowRect.bottom < rect.top && rowRect.bottom > nearestBottom) {
        nearestBottom = rowRect.bottom;
        nearest = tr;
      }
    }
    nearest?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  scrollToNearestSelectionBelow() {
    const container = this.tableScrollContainer?.nativeElement;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    let nearest: Element | null = null;
    let nearestTop = Infinity;
    for (const id of this.selectedObsIds()) {
      const td = container.querySelector(`td[data-obs-id="${id}"]`);
      if (!td) continue;
      const tr = td.closest('tr')!;
      const rowRect = tr.getBoundingClientRect();
      if (rowRect.top > rect.bottom && rowRect.top < nearestTop) {
        nearestTop = rowRect.top;
        nearest = tr;
      }
    }
    nearest?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  updateSelectionIndicators() {
    const container = this.tableScrollContainer?.nativeElement;
    if (!container || this.selectedObsIds().size === 0) {
      this.hasSelectionAbove.set(false);
      this.hasSelectionBelow.set(false);
      return;
    }
    const rect = container.getBoundingClientRect();
    let above = false, below = false;
    for (const id of this.selectedObsIds()) {
      const td = container.querySelector(`td[data-obs-id="${id}"]`);
      if (!td) continue;
      const rowRect = td.closest('tr')!.getBoundingClientRect();
      if (rowRect.bottom < rect.top) above = true;
      if (rowRect.top > rect.bottom) below = true;
      if (above && below) break;
    }
    this.hasSelectionAbove.set(above);
    this.hasSelectionBelow.set(below);
  }

  /** Guards every URL->state restore (initial load + popstate) against re-triggering
   * the very URL write it's applying — the methods below check this before calling
   * history.pushState/replaceState. */
  private restoringFromUrl = false;

  ngOnInit() {
    if (this.ocadbService.isAuthenticated()) {
      this.handleRequestLink();
      this.restoreStateFromUrl();
    }
    window.addEventListener('popstate', () => {
      if (this.ocadbService.isAuthenticated()) this.restoreStateFromUrl();
    });
  }

  /** Applies whatever search filters/sort/page and observation/file modal state the
   * current URL encodes — used both on initial load and on every popstate (Back/Forward).
   * Falls back to a plain empty-filters search when the URL has no state, matching the
   * app's previous unconditional `search()`-on-load behavior. */
  private async restoreStateFromUrl() {
    this.restoringFromUrl = true;
    try {
      const { search: s, view } = parseSearchParams(window.location.search);
      this.filters.set(s.filters);
      this.sortExpr.set(s.sortExpr);
      // The date/oca-jd toggle is separate UI state, not itself a filter field — without
      // this, a shared oca-jd search URL restores the oca_jd_from/to filter values
      // correctly (the search results are right) but the toggle stays on "date" and the
      // oca-jd inputs stay hidden until the user clicks the toggle themselves.
      this.dateRangeMode.set(s.filters.oca_jd_from != null || s.filters.oca_jd_to != null ? 'oca_jd' : 'date');
      // object/pi/sciprog/filter each have their own display-text signal driving the
      // autocomplete <input>'s [ngModel], separate from the filters() value the actual
      // search reads — restoring only `filters` leaves those boxes blank even though the
      // search itself is correctly scoped.
      this.objectQuery.set(s.filters.object ?? '');
      this.piQuery.set(s.filters.pi ?? '');
      this.sciprogQuery.set(s.filters.sciprog ?? '');
      this.filterQuery.set(s.filters.filter?.[0] ?? '');
      if (s.cone) {
        this.coneSearchExpanded.set(true);
        this.coneCoordinates.set(s.cone.coordinates);
        this.coneRadius.set(s.cone.radius);
        this.coneEpoch.set(s.cone.epoch);
      }

      this.hasSearched.set(true);
      this.showFilters.set(false);
      if (s.page > 1) {
        // Not goToPage(): its guard rejects any page > totalPages, and `total` isn't
        // known yet on a cold load, so totalPages would wrongly read as 1.
        await this.fetchObservationsPage(s.page);
        // search() would normally have populated these (telescopes, tags, objects, ...)
        // on the app's very first load — a cold load landing directly on page > 1 has to
        // do it itself, or the whole "Search tags" UI (gated on availableTags().length)
        // just silently never appears.
        await this.loadDropdowns();
      } else {
        await this.search();
      }

      if (view.obsName) {
        await this.openObservationByName(view.obsName);
        if (view.fileName) {
          const file = await this.ocadbService.fetchFileByFilename(view.fileName);
          if (file) this.selectedFile.set(file);
        } else {
          this.selectedFile.set(null);
        }
      } else if (view.fileName) {
        const file = await this.ocadbService.fetchFileByFilename(view.fileName);
        this.selectedObservation.set(null);
        this.selectedFile.set(file);
        this.observationNotFoundName.set(null);
      } else {
        this.selectedObservation.set(null);
        this.selectedFile.set(null);
        this.observationNotFoundName.set(null);
      }
    } finally {
      this.restoringFromUrl = false;
    }
  }

  /** Builds the query string for the current filters/sort/page plus whatever modal
   * happens to be open, so search-state writes never clobber an open modal's params
   * (and vice versa) — both syncSearchUrl() and syncModalUrl() are just this plus a
   * choice of replaceState vs pushState. */
  private currentUrlQueryString(): string {
    const searchState: UrlSearchState = {
      filters: this.filters(),
      cone: (this.coneSearchExpanded() && this.coneCoordinates().trim())
        ? { coordinates: this.coneCoordinates().trim(), radius: this.coneRadius(), epoch: this.coneEpoch() || '2000.0' }
        : null,
      sortExpr: this.sortExpr(),
      page: this.ocadbService.pagination().page,
    };
    const viewState: UrlViewState = {
      obsName: this.selectedObservation()?.obs_name ?? null,
      fileName: this.selectedFile()?.filename ?? null,
    };
    return buildSearchParams(searchState, viewState).toString();
  }

  /** Reflects current filters/sort/page into the URL via replaceState — no new
   * Back-button stop, since filter tweaks are refinements of the same search, not a
   * distinct navigable action. */
  private syncSearchUrl() {
    if (this.restoringFromUrl) return;
    const qs = this.currentUrlQueryString();
    window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
  }

  /** Reflects which observation/file modal is open into the URL via pushState — a real
   * Back-button stop, since opening/closing a modal is a distinct navigable action.
   * Skips the push if the resulting obs/file params haven't actually changed, since
   * openObservation() sets selectedObservation twice (partial, then full) for the same
   * logical observation and both calls land here. */
  private syncModalUrl() {
    if (this.restoringFromUrl) return;
    const qs = this.currentUrlQueryString();
    const current = new URLSearchParams(window.location.search);
    const next = new URLSearchParams(qs);
    if (current.get('obs') === next.get('obs') && current.get('file') === next.get('file')) return;
    window.history.pushState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
  }

  /** Dismisses the "observation not found" dialog and strips the stale obs= param from
   * the URL, so reloading doesn't immediately re-trigger the same dialog. */
  dismissObservationNotFound() {
    this.observationNotFoundName.set(null);
    this.syncModalUrl();
  }

  private handleLoginLink() {
    const link = consumeLoginLink();
    if (!link) return;
    if (!this.ocadbService.isAuthenticated()) {
      this.pendingLoginLink.set(link);
      return;
    }
    const current = this.ocadbService.currentUser() ?? '';
    if (current.toLowerCase() === link.identifier.toLowerCase()) return;
    if (window.confirm(`This login link is for ${link.identifier}, but you are logged in as ${current}. Log out and continue as ${link.identifier}?`)) {
      this.ocadbService.logout();
      this.pendingLoginLink.set(link);
    }
  }

  private onLoggedIn() {
    this.pendingLoginLink.set(null);
    this.handleRequestLink();
    // Not search(): a shared/reloaded URL's filters, oca-jd toggle, and open
    // observation/file are still sitting in the address bar at this point (ngOnInit
    // skipped restoring them since the user wasn't authenticated yet) — restore from
    // them now instead of dropping straight to a blank default search.
    this.restoreStateFromUrl();
  }

  openPasswordDialog() {
    this.passwordForm = { current: '', next: '', confirm: '' };
    this.passwordError.set(null);
    this.passwordSaved.set(false);
    this.passwordDialogOpen.set(true);
  }

  async savePassword(event: Event) {
    event.preventDefault();
    if (this.passwordForm.next.length < 8) {
      this.passwordError.set('The new password must be at least 8 characters long.');
      return;
    }
    if (this.passwordForm.next !== this.passwordForm.confirm) {
      this.passwordError.set('The passwords do not match.');
      return;
    }
    this.passwordSaving.set(true);
    const current = this.ocadbService.hasPassword() ? this.passwordForm.current : null;
    const error = await this.ocadbService.changePassword(current, this.passwordForm.next);
    this.passwordSaving.set(false);
    this.passwordError.set(error);
    if (!error) {
      this.passwordForm = { current: '', next: '', confirm: '' };
      this.passwordSaved.set(true);
      // Next time this browser offers the password screen first.
      rememberLoginMethod([this.ocadbService.currentUser(), lastIdentifier()], 'password');
    }
  }

  openSourceFile(file: FitsFile) {
    const current = this.selectedFile();
    if (current) this.fileHistory.update(h => [...h, current]);
    this.selectedFile.set(file);
    this.syncModalUrl();
  }

  async openLineageFile(filename: string) {
    const file = await this.ocadbService.fetchFileByFilename(filename);
    if (!file) return;
    this.openSourceFile(file);
  }

  closeFileViewer() {
    this.selectedFile.set(null);
    this.fileHistory.set([]);
    this.syncModalUrl();
  }

  /** Closes the observation modal — used in place of the inline `selectedObservation.set(null)`
   * calls in the template so the URL stays in sync. */
  closeObservation() {
    this.selectedObservation.set(null);
    this.syncModalUrl();
  }

  async openMetadata(obs: Observation) {
    if (obs.metadata && Object.keys(obs.metadata).length > 0) {
      this.selectedMetadata.set({ obs_name: obs.obs_name, metadata: obs.metadata });
      return;
    }
    if (!obs._id) return;
    const full = await this.ocadbService.fetchObservationById(obs._id);
    if (!full) return;
    this.displayedObservations.update(list => list.map(o => o._id === full._id ? full : o));
    this.selectedMetadata.set({ obs_name: full.obs_name, metadata: full.metadata });
  }

  async openObservation(obs: Observation) {
    this.selectedObservation.set(obs);
    this.observationNotFoundName.set(null);
    this.filesLoading.set(true);
    this.calibrationFilesLoading.set(true);
    this.sourceFilesView.set('list');
    this.selectedLineage.set(null);
    this.lineageFileStatuses.set({});
    this.cy?.destroy();
    this.cy = null;
    this.syncModalUrl();
    if (!obs._id) return;
    const full = await this.ocadbService.fetchObservationById(obs._id);
    if (!full || this.selectedObservation()?._id !== obs._id) return;
    this.selectedObservation.set(full);
    this.filesLoading.set(false);
    this.displayedObservations.update(list =>
      list.map(o => o._id === full._id ? full : o)
    );
    this.syncModalUrl();
  }

  /** Same as openObservation(), but resolves by obs_name instead of a pre-fetched
   * Observation object — used to restore an observation modal from a shared URL, where
   * only the name is known. */
  async openObservationByName(name: string) {
    this.filesLoading.set(true);
    this.calibrationFilesLoading.set(true);
    this.sourceFilesView.set('list');
    this.selectedLineage.set(null);
    this.lineageFileStatuses.set({});
    this.cy?.destroy();
    this.cy = null;
    const full = await this.ocadbService.fetchObservationByName(name);
    if (!full) {
      this.filesLoading.set(false);
      this.observationNotFoundName.set(name);
      return;
    }
    this.observationNotFoundName.set(null);
    this.selectedObservation.set(full);
    this.filesLoading.set(false);
    this.displayedObservations.update(list =>
      list.some(o => o._id === full._id) ? list.map(o => o._id === full._id ? full : o) : list
    );
  }

  sourceFilesView = signal<'list' | 'lineage'>('list');

  lineageFileStatuses = signal<Record<string, StorageStatus>>({});
  lineageStatusesLoading = signal(false);

  @ViewChild('lineageCyContainer') lineageCyContainerRef?: ElementRef<HTMLDivElement>;
  @ViewChild('obsModalRightColumn') obsModalRightColumnRef?: ElementRef<HTMLDivElement>;

  private static readonly FILES_BOX_HEIGHT_PX = 128; // h-32

  /** Hypothetical Files box height if it were evenly split 50/50 with Source Files —
   * used only as a baseline for lineageExtraWidth() below, since Files itself no longer
   * actually uses this height (see filesBoxHeightPx()). */
  private defaultFilesHeightPx(): number {
    const el = this.obsModalRightColumnRef?.nativeElement;
    if (!el) return 0;
    const gap = 16; // gap-4 between Files and Source Files
    return (el.clientHeight - gap) / 2;
  }

  /** Files box height in px — always the compact fixed height (most observations only
   * have a couple of files), scrollable internally if there happen to be more, so
   * Source Files/the lineage graph get the rest of the column's height by default. */
  filesBoxHeightPx(): number {
    return AppComponent.FILES_BOX_HEIGHT_PX;
  }

  /** How much wider the observation modal should grow in lineage view, so the lineage
   * box's width gain matches the height it gains over a hypothetical 50/50 split
   * (instead of ballooning to fill the viewport). */
  lineageExtraWidth(): number {
    return Math.max(0, this.defaultFilesHeightPx() - AppComponent.FILES_BOX_HEIGHT_PX);
  }
  private cy: cytoscape.Core | null = null;

  showSourceFilesListView() {
    this.sourceFilesView.set('list');
  }

  async showSourceFilesLineageView() {
    this.sourceFilesView.set('lineage');
    if (this.selectedLineage()) {
      // Already fetched for the current observation — the container div was torn down
      // and rebuilt while this view was hidden, so the old cy instance's canvas is gone
      // even though the data hasn't changed. Just re-render into the fresh container.
      setTimeout(() => this.renderLineageGraph());
      return;
    }
    const obs = this.selectedObservation();
    if (!obs?._id) return;
    this.lineageLoading.set(true);
    const lineage = await this.ocadbService.fetchFileLineage(obs._id);
    this.lineageLoading.set(false);
    this.selectedLineage.set(lineage);
    setTimeout(() => this.renderLineageGraph());
    // The tree is fully drawable from `lineage` alone (structure, badges, labels) — storage
    // status is fetched separately afterward so the tree never waits on it, and fills in
    // in place once it lands.
    this.fetchLineageFileStatuses(lineage ? Object.keys(lineage.nodes) : []);
  }

  private async fetchLineageFileStatuses(filenames: string[]) {
    const unique = [...new Set(filenames)];
    if (!unique.length) return;
    this.lineageStatusesLoading.set(true);
    const statuses = await this.ocadbService.fetchFileStatuses(unique);
    this.lineageStatusesLoading.set(false);
    if (!statuses) return;
    this.lineageFileStatuses.set(statuses);
    // Patch the already-rendered graph in place rather than re-laying-out from scratch —
    // fcose is a physics-based layout, so re-running it on every status arrival would
    // reshuffle node positions the user is already looking at.
    if (!this.cy) return;
    for (const [filename, status] of Object.entries(statuses)) {
      this.cy.getElementById(filename).data('cloudStatus', status.cloud.status);
    }
  }

  /** Function label (flat/dark/zero/...) when the file's own IMAGETYP says something
   * meaningful, otherwise its file_class type (RAW/ZDF/MASTER/...) — used for graph node
   * labels, where every node is a first-class box regardless of tree position (unlike the
   * old flat-list rendering, a true graph needs no root/depth special-casing here). */
  objectKeys(obj: Record<string, unknown>): string[] {
    return Object.keys(obj);
  }

  getGraphNodeLabel(node: FileLineage['nodes'][string]): string {
    const imagetyp = node.image_type?.toLowerCase();
    if (imagetyp && imagetyp !== 'raw' && imagetyp !== 'object') return imagetyp;
    return this.getFileLabelByType(node.file_class);
  }

  /** Builds a fresh Cytoscape instance from selectedLineage() into #lineageCyContainer,
   * laid out with fcose (a force-directed "compound spring embedder"). Unlike the
   * previous dagre/layered layout, fcose doesn't cram every same-depth sibling into one
   * row — nodes repel each other and spread into whatever 2D space is available, so a
   * master file with 20 calibration sources fans out organically instead of becoming an
   * unreadable wide strip. */
  private renderLineageGraph() {
    const container = this.lineageCyContainerRef?.nativeElement;
    const lineage = this.selectedLineage();
    if (!container || !lineage) return;

    this.cy?.destroy();

    const nodeIds = new Set(Object.keys(lineage.nodes));
    const elements: cytoscape.ElementDefinition[] = [];
    for (const filename of nodeIds) {
      const node = lineage.nodes[filename];
      elements.push({
        data: {
          id: filename,
          filename,
          resolved: true,
          badgeLabel: this.getGraphNodeLabel(node),
          fileClass: node.file_class,
          cloudStatus: this.lineageFileStatuses()[filename]?.cloud.status ?? node.cloud_status,
        },
      });
    }
    for (const e of lineage.edges) {
      for (const name of [e.from, e.to]) {
        if (!nodeIds.has(name)) {
          // A source_filenames entry with no matching FITSFile document (not yet
          // ingested) still needs a node to draw the edge into — same "?" fallback as
          // the list view.
          nodeIds.add(name);
          elements.push({ data: { id: name, filename: name, resolved: false, badgeLabel: '?' } });
        }
      }
      elements.push({ data: { id: `${e.from}->${e.to}`, source: e.from, target: e.to } });
    }

    // Fixed spacing constants hold up fine for a handful of nodes but collapse into an
    // unreadable overlapping mess once a real observation's lineage pulls in dozens of
    // calibration files — fcose's repulsion needs to grow with the node count or the
    // physics settle into overlap long before nodes have room to spread apart.
    const nodeCount = nodeIds.size;
    const nodeSeparation = Math.min(600, 180 + nodeCount * 6);
    const idealEdgeLength = Math.min(500, 160 + nodeCount * 5);
    const nodeRepulsion = 10000 + nodeCount * 1200;

    this.cy = cytoscape({
      container,
      elements,
      userZoomingEnabled: true,
      userPanningEnabled: true,
      boxSelectionEnabled: false,
      style: [
        {
          selector: 'node',
          style: {
            'shape': 'round-rectangle',
            'width': 140,
            'height': 56,
            'background-color': (n: any) => (LINEAGE_NODE_COLORS[n.data('fileClass')] ?? LINEAGE_NODE_COLORS['default']).bg,
            'border-width': 1.5,
            'border-color': (n: any) => (LINEAGE_NODE_COLORS[n.data('fileClass')] ?? LINEAGE_NODE_COLORS['default']).border,
            'label': (n: any) => `${n.data('badgeLabel')}\n${n.data('filename')}${n.data('cloudStatus') ? '\n☁ ' + n.data('cloudStatus') : ''}`,
            'color': (n: any) => (LINEAGE_NODE_COLORS[n.data('fileClass')] ?? LINEAGE_NODE_COLORS['default']).text,
            'font-family': 'monospace',
            'font-size': 9,
            'text-wrap': 'wrap',
            'text-max-width': '120px',
            'text-valign': 'center',
            'text-halign': 'center',
            'text-overflow-wrap': 'anywhere',
          },
        },
        { selector: 'node[!resolved]', style: { 'border-style': 'dashed' } },
        { selector: 'node.cy-hover', style: { 'cursor': 'pointer' } as any },
        {
          selector: 'edge',
          style: {
            'curve-style': 'bezier',
            'width': 1.5,
            'line-color': '#475569',
            'source-arrow-color': '#475569',
            'source-arrow-shape': 'triangle',
            'arrow-scale': 0.9,
            // Labels sit near whichever endpoint the user is actually hovering over
            // (source-label near the edge's source node, target-label near its target),
            // rather than at the edge midpoint — with many edges fanning through the
            // middle of the graph, midpoint labels for different edges land on top of
            // each other far from the rectangle the user is pointing at.
            'source-label': 'data(sourceLabel)',
            'target-label': 'data(targetLabel)',
            'source-text-offset': 24,
            'target-text-offset': 24,
            'font-family': 'monospace',
            'font-size': 8,
            'color': '#e2e8f0',
            'text-background-color': '#0b0d17',
            'text-background-opacity': 1,
            'text-background-padding': '2px',
          },
        },
        {
          selector: '.lineage-faded',
          style: { 'opacity': 0.2 },
        },
        {
          // Scoped to edges specifically — 'width' is a valid property on both nodes
          // (box width) and edges (line width), so an unscoped '.lineage-highlighted'
          // selector here was also shrinking the hovered node's own box down to 2.5px,
          // which is what made it look like the hovered rectangle vanished/blinked.
          selector: 'edge.lineage-highlighted',
          style: {
            'line-color': '#38bdf8',
            'source-arrow-color': '#38bdf8',
            'width': 2.5,
            'opacity': 1,
          },
        },
        {
          selector: 'node.lineage-highlighted',
          style: { 'border-width': 2.5, 'border-color': '#38bdf8', 'opacity': 1 } as any,
        },
      ],
      layout: {
        name: 'fcose',
        // 'proof' runs more iterations and weighs overlap-avoidance more heavily than
        // 'default' — worth the extra layout time here since this runs once per
        // observation open, not on every frame, and overlap is the actual complaint.
        quality: 'proof',
        animate: false,
        numIter: 5000,
        // Without this, fcose spaces nodes using only their fixed width/height (140x56)
        // and ignores that the label itself (badge + filename + status, wrapped to 3
        // lines) can render right up to — or past — those bounds, so boxes end up
        // overlapping and their edges appear to converge on a single jumbled point
        // instead of fanning out cleanly.
        nodeDimensionsIncludeLabels: true,
        nodeSeparation,
        idealEdgeLength,
        nodeRepulsion,
      } as any,
    });

    this.cy.on('tap', 'node', evt => {
      const n = evt.target;
      if (n.data('resolved')) this.openLineageFile(n.id());
    });

    this.cy.on('mouseover', 'node', evt => {
      const n = evt.target;
      const neighborhood = n.closedNeighborhood();
      this.cy!.elements().difference(neighborhood).addClass('lineage-faded');
      neighborhood.addClass('lineage-highlighted');
      n.connectedEdges().forEach((edge: any) => {
        const isSource = edge.data('source') === n.id();
        const otherEnd = isSource ? edge.data('target') : edge.data('source');
        if (isSource) {
          edge.data('sourceLabel', `${otherEnd} →`);
          edge.data('targetLabel', '');
        } else {
          edge.data('sourceLabel', '');
          edge.data('targetLabel', `→ ${otherEnd}`);
        }
      });
    });
    this.cy.on('mouseout', 'node', () => {
      this.cy!.elements().removeClass('lineage-faded lineage-highlighted');
      this.cy!.edges().forEach((edge: any) => {
        edge.data('sourceLabel', '');
        edge.data('targetLabel', '');
      });
    });

    this.cy.ready(() => this.cy!.fit(undefined, 24));
  }

  handleLogout() {
    this.ocadbService.logout();
    this.displayedObservations.set([]);
  }

  updateFilter(key: keyof SearchFilters, value: any) {
    this.filters.update(f => ({ ...f, [key]: value || null }));
  }

  readonly SYSTEM_TAGS = new Set(['raw', 'zdf', 'metadata', 'master']);
  readonly NON_ADDABLE_TAGS = new Set(['raw', 'zdf', 'metadata']);
  isSystemTag(tag: string): boolean { return this.SYSTEM_TAGS.has(tag); }

  readonly TAG_PALETTE: string[] = [
    'bg-red-900/40 text-red-300 border-red-600/50',
    'bg-red-950/60 text-red-200 border-red-700/50',
    'bg-orange-900/40 text-orange-300 border-orange-600/50',
    'bg-orange-950/60 text-orange-200 border-orange-700/50',
    'bg-amber-900/30 text-amber-300 border-amber-600/50',
    'bg-amber-950/60 text-amber-200 border-amber-700/50',
    'bg-yellow-900/40 text-yellow-300 border-yellow-600/50',
    'bg-yellow-950/60 text-yellow-200 border-yellow-700/50',
    'bg-lime-900/40 text-lime-300 border-lime-600/50',
    'bg-lime-950/60 text-lime-200 border-lime-700/50',
    'bg-green-900/40 text-green-300 border-green-600/50',
    'bg-green-950/60 text-green-200 border-green-700/50',
    'bg-emerald-900/40 text-emerald-300 border-emerald-600/50',
    'bg-emerald-950/60 text-emerald-200 border-emerald-700/50',
    'bg-teal-900/40 text-teal-300 border-teal-600/50',
    'bg-teal-950/60 text-teal-200 border-teal-700/50',
    'bg-cyan-900/40 text-cyan-300 border-cyan-600/50',
    'bg-cyan-950/60 text-cyan-200 border-cyan-700/50',
    'bg-sky-900/40 text-sky-300 border-sky-600/50',
    'bg-sky-950/60 text-sky-200 border-sky-700/50',
    'bg-blue-900/40 text-blue-300 border-blue-600/50',
    'bg-blue-950/60 text-blue-200 border-blue-700/50',
    'bg-indigo-900/40 text-indigo-300 border-indigo-600/50',
    'bg-indigo-950/60 text-indigo-200 border-indigo-700/50',
    'bg-violet-900/30 text-violet-300 border-violet-600/50',
    'bg-violet-950/60 text-violet-200 border-violet-700/50',
    'bg-purple-900/40 text-purple-300 border-purple-600/50',
    'bg-purple-950/60 text-purple-200 border-purple-700/50',
    'bg-fuchsia-900/40 text-fuchsia-300 border-fuchsia-600/50',
    'bg-fuchsia-950/60 text-fuchsia-200 border-fuchsia-700/50',
    'bg-rose-900/40 text-rose-300 border-rose-600/50',
    'bg-rose-950/60 text-rose-200 border-rose-700/50',
  ];

  private readonly TAG_COLOR_MAP: Record<string, number> = {
    zdf: 12, raw: 4, metadata: 24, master: 18, source: 16, tmp: 2, test: 6,
  };
  private readonly RESERVED_PALETTE_INDICES = new Set([2, 4, 6, 12, 16, 18, 24]);

  pickColorForTag(tagName: string): string {
    if (this.TAG_COLOR_MAP[tagName] !== undefined)
      return this.TAG_PALETTE[this.TAG_COLOR_MAP[tagName]];
    const free = this.TAG_PALETTE.filter((_, i) => !this.RESERVED_PALETTE_INDICES.has(i));
    let h = 5381;
    for (let i = 0; i < tagName.length; i++) h = ((h * 33) ^ tagName.charCodeAt(i)) >>> 0;
    return free[h % free.length];
  }

  sortedObsTags(tags: string[]): string[] {
    return [...tags].sort((a, b) => {
      const pa = this.TAG_PRIORITY[a] ?? 99;
      const pb = this.TAG_PRIORITY[b] ?? 99;
      return pa !== pb ? pa - pb : a.localeCompare(b);
    });
  }

  searchTags = signal<SearchTag[]>([]);
  tagsDropdownOpen = signal(false);
  userMenuOpen = signal(false);

  private readonly TAG_PRIORITY: Record<string, number> = { zdf: 0, raw: 1, metadata: 2 };
  availableTags = computed(() => {
    const active = new Set(this.filters().tags ?? []);
    return this.searchTags()
      .filter(t => !active.has(t.tag_name ?? ''))
      .sort((a, b) => {
        const pa = this.TAG_PRIORITY[a.tag_name ?? ''] ?? 99;
        const pb = this.TAG_PRIORITY[b.tag_name ?? ''] ?? 99;
        return pa !== pb ? pa - pb : (a.tag_name ?? '').localeCompare(b.tag_name ?? '');
      });
  });

  // Bulk tag dialog
  batchTagDialogOpen = signal(false);
  batchTagLoading = signal(false);

  batchTagAddList = signal<string[]>([]);
  batchTagAddInputOpen = signal(false);
  batchTagAddQuery = signal('');
  batchTagAddDropdownOpen = signal(false);
  batchTagAddError = signal('');
  @ViewChild('batchTagAddInput') batchTagAddInputRef?: ElementRef<HTMLInputElement>;

  batchTagRemoveList = signal<string[]>([]);
  batchTagRemoveInputOpen = signal(false);
  batchTagRemoveQuery = signal('');
  batchTagRemoveDropdownOpen = signal(false);
  batchTagRemoveError = signal('');
  @ViewChild('batchTagRemoveInput') batchTagRemoveInputRef?: ElementRef<HTMLInputElement>;

  filteredBatchAddTags = computed(() => {
    const q = this.batchTagAddQuery().toLowerCase();
    const already = new Set(this.batchTagAddList());
    return this.searchTags()
      .filter(t => !already.has(t.tag_name ?? '') && !this.NON_ADDABLE_TAGS.has(t.tag_name ?? '') && (!q || (t.tag_name ?? '').toLowerCase().includes(q)))
      .sort((a, b) => {
        const pa = this.TAG_PRIORITY[a.tag_name ?? ''] ?? 99;
        const pb = this.TAG_PRIORITY[b.tag_name ?? ''] ?? 99;
        return pa !== pb ? pa - pb : (a.tag_name ?? '').localeCompare(b.tag_name ?? '');
      });
  });

  filteredBatchRemoveTags = computed(() => {
    const q = this.batchTagRemoveQuery().toLowerCase();
    const already = new Set(this.batchTagRemoveList());
    return this.searchTags()
      .filter(t => !already.has(t.tag_name ?? '') && !this.SYSTEM_TAGS.has(t.tag_name ?? '') && (!q || (t.tag_name ?? '').toLowerCase().includes(q)))
      .sort((a, b) => {
        const pa = this.TAG_PRIORITY[a.tag_name ?? ''] ?? 99;
        const pb = this.TAG_PRIORITY[b.tag_name ?? ''] ?? 99;
        return pa !== pb ? pa - pb : (a.tag_name ?? '').localeCompare(b.tag_name ?? '');
      });
  });

  openBatchTagDialog() {
    this.batchTagAddList.set([]);
    this.batchTagRemoveList.set([]);
    this.closeBatchTagAddInput();
    this.closeBatchTagRemoveInput();
    this.batchTagDialogOpen.set(true);
  }

  closeBatchTagDialog() {
    this.batchTagDialogOpen.set(false);
  }

  openBatchTagAddInput() {
    this.batchTagAddQuery.set('');
    this.batchTagAddInputOpen.set(true);
    this.batchTagAddDropdownOpen.set(true);
    setTimeout(() => this.batchTagAddInputRef?.nativeElement.focus());
  }

  closeBatchTagAddInput() {
    this.batchTagAddInputOpen.set(false);
    this.batchTagAddDropdownOpen.set(false);
    this.batchTagAddQuery.set('');
    this.batchTagAddError.set('');
  }

  addToBatchAddList(tagName: string) {
    if (this.SYSTEM_TAGS.has(tagName.toLowerCase())) {
      this.batchTagAddError.set('not a user-controlled tag');
      setTimeout(() => this.batchTagAddError.set(''), 2500);
      return;
    }
    this.batchTagAddError.set('');
    this.batchTagAddList.update(list => list.includes(tagName) ? list : [...list, tagName]);
    this.closeBatchTagAddInput();
  }

  onBatchTagAddKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      const matches = this.filteredBatchAddTags();
      if (matches.length === 1) { this.addToBatchAddList(matches[0].tag_name!); }
      else if (this.batchTagAddQuery().trim()) { this.openBatchNewTagDialog(); }
      event.preventDefault();
    } else if (event.key === 'Escape') { this.closeBatchTagAddInput(); }
  }

  openBatchTagRemoveInput() {
    this.batchTagRemoveQuery.set('');
    this.batchTagRemoveInputOpen.set(true);
    this.batchTagRemoveDropdownOpen.set(true);
    setTimeout(() => this.batchTagRemoveInputRef?.nativeElement.focus());
  }

  closeBatchTagRemoveInput() {
    this.batchTagRemoveInputOpen.set(false);
    this.batchTagRemoveDropdownOpen.set(false);
    this.batchTagRemoveQuery.set('');
    this.batchTagRemoveError.set('');
  }

  addToBatchRemoveList(tagName: string) {
    if (this.SYSTEM_TAGS.has(tagName.toLowerCase())) {
      this.batchTagRemoveError.set('not a user-controlled tag');
      setTimeout(() => this.batchTagRemoveError.set(''), 2500);
      return;
    }
    this.batchTagRemoveError.set('');
    this.batchTagRemoveList.update(list => list.includes(tagName) ? list : [...list, tagName]);
    this.closeBatchTagRemoveInput();
  }

  onBatchTagRemoveKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      const matches = this.filteredBatchRemoveTags();
      if (matches.length === 1) { this.addToBatchRemoveList(matches[0].tag_name!); }
      else if (this.batchTagRemoveQuery().trim()) { this.addToBatchRemoveList(this.batchTagRemoveQuery().trim()); }
      event.preventDefault();
    } else if (event.key === 'Escape') { this.closeBatchTagRemoveInput(); }
  }

  async submitBulkTag() {
    const tagsToAdd = this.batchTagAddList();
    const tagsToRemove = this.batchTagRemoveList();
    if (!tagsToAdd.length && !tagsToRemove.length) return;
    this.batchTagLoading.set(true);
    const ids = [...this.selectedObsIds()];
    const ok = await this.ocadbService.bulkTagObservations(ids, tagsToAdd, tagsToRemove);
    this.batchTagLoading.set(false);
    if (ok) {
      this.displayedObservations.update(list =>
        list.map(o => {
          if (!o._id || !ids.includes(o._id)) return o;
          const current = new Set(o.obs_tags ?? []);
          tagsToAdd.forEach(t => current.add(t));
          tagsToRemove.forEach(t => current.delete(t));
          return { ...o, obs_tags: [...current] };
        })
      );
      this.closeBatchTagDialog();
    }
  }

  // Observation viewer — add tag inline combo-box
  obsTagInputOpen = signal(false);
  obsTagQuery = signal('');
  obsTagDropdownOpen = signal(false);
  obsTagDialogOpen = signal(false);
  obsTagError = signal('');
  newTagName = signal('');
  newTagDescription = signal('');
  newTagColor = signal('');

  filteredSearchTags = computed(() => {
    const q = this.obsTagQuery().toLowerCase();
    const existing = new Set(this.selectedObservation()?.obs_tags ?? []);
    return this.searchTags()
      .filter(t => !existing.has(t.tag_name ?? '') && !this.NON_ADDABLE_TAGS.has(t.tag_name ?? '') && (!q || (t.tag_name ?? '').toLowerCase().includes(q)))
      .sort((a, b) => {
        const pa = this.TAG_PRIORITY[a.tag_name ?? ''] ?? 99;
        const pb = this.TAG_PRIORITY[b.tag_name ?? ''] ?? 99;
        return pa !== pb ? pa - pb : (a.tag_name ?? '').localeCompare(b.tag_name ?? '');
      });
  });

  openObsTagInput() {
    this.obsTagQuery.set('');
    this.obsTagInputOpen.set(true);
    this.obsTagDropdownOpen.set(true);
    setTimeout(() => this.obsTagInputRef?.nativeElement.focus());
  }

  async removeObsTagFromObs(tag: string) {
    const obs = this.selectedObservation();
    if (!obs?._id) return;
    const updatedTags = await this.ocadbService.removeObsTag(obs._id, tag);
    if (updatedTags !== null) this.applyObsTagsUpdate(obs._id, updatedTags);
  }

  closeObsTagInput() {
    this.obsTagInputOpen.set(false);
    this.obsTagDropdownOpen.set(false);
    this.obsTagQuery.set('');
    this.obsTagError.set('');
  }

  private applyObsTagsUpdate(obsId: string, updatedTags: string[]) {
    this.selectedObservation.update(o => o ? { ...o, obs_tags: updatedTags } : o);
    this.displayedObservations.update(list =>
      list.map(o => o._id === obsId ? { ...o, obs_tags: updatedTags } : o)
    );
  }

  async selectObsTag(tagName: string) {
    const obs = this.selectedObservation();
    if (!obs?._id) return;
    if (this.SYSTEM_TAGS.has(tagName.toLowerCase())) {
      this.obsTagError.set('not a user-controlled tag');
      setTimeout(() => this.obsTagError.set(''), 2500);
      return;
    }
    this.obsTagError.set('');
    this.closeObsTagInput();
    const updatedTags = await this.ocadbService.addObsTag(obs._id, tagName);
    if (updatedTags) this.applyObsTagsUpdate(obs._id, updatedTags);
  }

  newTagContext = signal<'obs' | 'batch'>('obs');

  openNewTagDialog() {
    this.newTagContext.set('obs');
    const name = this.obsTagQuery();
    this.newTagName.set(name);
    this.newTagDescription.set('');
    this.newTagColor.set(this.pickColorForTag(name));
    this.obsTagDropdownOpen.set(false);
    this.obsTagDialogOpen.set(true);
  }

  openBatchNewTagDialog() {
    if (this.SYSTEM_TAGS.has(this.batchTagAddQuery().trim().toLowerCase())) {
      this.batchTagAddError.set('not a user-controlled tag');
      setTimeout(() => this.batchTagAddError.set(''), 2500);
      return;
    }
    this.newTagContext.set('batch');
    const name = this.batchTagAddQuery();
    this.newTagName.set(name);
    this.newTagDescription.set('');
    this.newTagColor.set(this.pickColorForTag(name));
    this.batchTagAddDropdownOpen.set(false);
    this.obsTagDialogOpen.set(true);
  }

  closeTagDialog() {
    this.obsTagDialogOpen.set(false);
    this.obsTagInputOpen.set(false);
    this.obsTagQuery.set('');
  }

  // --- Tag manager (moderator-only "Edit tags" modal) — lets a moderator rename,
  // re-describe/re-color, or delete a user-created tag. System tags (raw/zdf/metadata/
  // master) are excluded: they're auto-applied from file_class at ingest time, not
  // looked up from the SearchTag catalog, so renaming/deleting them here would just
  // desync the catalog from what the backend keeps re-adding.
  tagManagerOpen = signal(false);
  tagManagerLoading = signal(false);
  tagManagerTags = computed(() => this.searchTags().filter(t => !this.SYSTEM_TAGS.has(t.tag_name ?? '')));

  editingTagName = signal<string | null>(null);
  editTagNameInput = signal('');
  editTagDescriptionInput = signal('');
  editTagColorInput = signal('');
  editTagSaving = signal(false);
  editTagError = signal('');

  confirmRemoveTagName = signal<string | null>(null);

  async openTagManager() {
    this.tagManagerOpen.set(true);
    this.tagManagerLoading.set(true);
    this.searchTags.set(await this.ocadbService.fetchSearchTags());
    this.tagManagerLoading.set(false);
  }

  closeTagManager() {
    this.tagManagerOpen.set(false);
    this.editingTagName.set(null);
    this.confirmRemoveTagName.set(null);
  }

  openEditTag(tag: SearchTag) {
    this.editingTagName.set(tag.tag_name);
    this.editTagNameInput.set(tag.tag_name ?? '');
    this.editTagDescriptionInput.set(tag.tag_description ?? '');
    this.editTagColorInput.set(tag.tag_color ?? this.pickColorForTag(tag.tag_name ?? ''));
    this.editTagError.set('');
  }

  closeEditTag() {
    this.editingTagName.set(null);
    this.editTagError.set('');
  }

  async saveEditTag() {
    const originalName = this.editingTagName();
    if (!originalName) return;
    const newName = this.editTagNameInput().trim();
    if (!newName) return;
    this.editTagSaving.set(true);
    this.editTagError.set('');
    const result = await this.ocadbService.updateSearchTag(originalName, {
      tag_name: newName !== originalName ? newName : undefined,
      tag_description: this.editTagDescriptionInput().trim(),
      tag_color: this.editTagColorInput(),
    });
    this.editTagSaving.set(false);
    if (!result) {
      this.editTagError.set('Failed to update tag.');
      return;
    }
    if ('error' in result) {
      this.editTagError.set(result.error);
      return;
    }
    this.searchTags.update(tags => tags.map(t => t.tag_name === originalName ? result : t));
    this.closeEditTag();
  }

  /** Two-click confirm: first click arms it (button reads "Confirm remove?" for 3s),
   * second click while armed actually deletes — enough friction for a destructive,
   * cascading action without a jarring native confirm() or a whole extra dialog. */
  confirmRemoveTag(tagName: string) {
    if (this.confirmRemoveTagName() === tagName) {
      this.removeSearchTag(tagName);
      return;
    }
    this.confirmRemoveTagName.set(tagName);
    setTimeout(() => {
      if (this.confirmRemoveTagName() === tagName) this.confirmRemoveTagName.set(null);
    }, 3000);
  }

  private async removeSearchTag(tagName: string) {
    this.confirmRemoveTagName.set(null);
    const result = await this.ocadbService.deleteSearchTag(tagName);
    if (result) {
      this.searchTags.update(tags => tags.filter(t => t.tag_name !== tagName));
    }
  }

  async submitNewTag() {
    const name = this.newTagName().trim();
    if (!name) return;
    const created = await this.ocadbService.createSearchTag(name, this.newTagDescription().trim(), this.newTagColor());
    if (created) {
      this.searchTags.update(tags => [...tags, created]);
    }
    if (this.newTagContext() === 'batch') {
      this.addToBatchAddList(name);
    } else {
      await this.selectObsTag(name);
    }
    this.obsTagDialogOpen.set(false);
  }

  onObsTagKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      const q = this.obsTagQuery().trim();
      const matches = this.filteredSearchTags();
      if (matches.length === 1) { this.selectObsTag(matches[0].tag_name!); }
      else if (q && this.SYSTEM_TAGS.has(q.toLowerCase())) {
        this.obsTagError.set('not a user-controlled tag');
        setTimeout(() => this.obsTagError.set(''), 2500);
      } else { this.openNewTagDialog(); }
      event.preventDefault();
    } else if (event.key === 'Escape') {
      this.closeObsTagInput();
    }
  }

  toggleTag(tag: string) {
    this.filters.update(f => {
      const current = new Set(f.tags ?? []);
      current.has(tag) ? current.delete(tag) : current.add(tag);
      return { ...f, tags: current.size ? [...current] : null };
    });
    this.search();
  }

  formatDateInput(event: Event, key: 'date_obs_from' | 'date_obs_to') {
    const input = event.target as HTMLInputElement;
    const selStart = input.selectionStart ?? input.value.length;
    const digitsBeforeCursor = input.value.slice(0, selStart).replace(/\D/g, '').length;

    const raw = input.value.replace(/\D/g, '').slice(0, 8);
    let formatted = raw;
    if (raw.length > 4) formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    if (raw.length > 6) formatted = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;

    input.value = formatted;

    let digitsSeen = 0;
    let newCursor = formatted.length;
    for (let i = 0; i < formatted.length; i++) {
      if (formatted[i] !== '-') digitsSeen++;
      if (digitsSeen === digitsBeforeCursor) {
        newCursor = i + 1;
        if (newCursor < formatted.length && formatted[newCursor] === '-') newCursor++;
        break;
      }
    }
    input.setSelectionRange(newCursor, newCursor);

    if (formatted.length === 10) {
      const time = key === 'date_obs_from' ? ' 00:00:00' : ' 23:59:59';
      this.updateFilter(key, formatted + time);
    } else {
      this.updateFilter(key, null);
    }
  }

  updateFilterArray(key: keyof SearchFilters, value: string) {
    const items = value ? value.split(',').map(s => s.trim()).filter(Boolean) : null;
    this.filters.update(f => ({ ...f, [key]: items }));
  }

  private readonly FILTER_CHIP_LABELS: Partial<Record<keyof SearchFilters, string>> = {
    telescop: 'Telescope',
    imagetyp: 'Image type',
    obstype: 'Obs type',
    object: 'Object',
    obs_name: 'Obs name',
    pi: 'PI',
    sciprog: 'Sci prog',
  };

  searchChips = computed(() => {
    const f = this.filters();
    const chips: { key: string; label: string; remove: () => void }[] = [];

    (Object.keys(this.FILTER_CHIP_LABELS) as (keyof SearchFilters)[]).forEach(key => {
      // When cone search is active, search() nulls out `object` for the actual query
      // (baseFilters below) — showing an "Object: X" chip alongside "Cone: ..." would
      // claim a filter that isn't really applied, so suppress it in that mode.
      if (key === 'object' && this.coneSearchExpanded()) return;
      const value = f[key];
      if (value) chips.push({ key, label: `${this.FILTER_CHIP_LABELS[key]}: ${value}`, remove: () => this.removeSearchChip(key) });
    });

    if (f.filter?.length) {
      chips.push({ key: 'filter', label: `Filter: ${f.filter.join(', ')}`, remove: () => this.removeSearchChip('filter') });
    }
    if (f.file_types?.length) {
      chips.push({ key: 'file_types', label: `File types: ${f.file_types.join(', ')}`, remove: () => this.removeSearchChip('file_types') });
    }
    if (f.tags?.length) {
      chips.push({ key: 'tags', label: `Tags: ${f.tags.join(', ')}`, remove: () => this.removeSearchChip('tags') });
    }
    if (f.date_obs_from || f.date_obs_to) {
      const from = f.date_obs_from?.slice(0, 10) ?? '…';
      const to = f.date_obs_to?.slice(0, 10) ?? '…';
      chips.push({ key: 'date_obs', label: `Date: ${from} → ${to}`, remove: () => this.removeSearchChip('date_obs') });
    }
    if (f.oca_jd_from || f.oca_jd_to) {
      chips.push({ key: 'oca_jd', label: `OCA JD: ${f.oca_jd_from ?? '…'} → ${f.oca_jd_to ?? '…'}`, remove: () => this.removeSearchChip('oca_jd') });
    }
    if (f.exptime_from || f.exptime_to) {
      chips.push({ key: 'exptime', label: `Exp time: ${f.exptime_from ?? '…'} → ${f.exptime_to ?? '…'}`, remove: () => this.removeSearchChip('exptime') });
    }
    if (f.jd_from || f.jd_to) {
      chips.push({ key: 'jd', label: `JD: ${f.jd_from ?? '…'} → ${f.jd_to ?? '…'}`, remove: () => this.removeSearchChip('jd') });
    }
    if (this.coneSearchExpanded() && this.coneCoordinates().trim()) {
      chips.push({ key: 'cone_search', label: `Cone: ${this.coneCoordinates().trim()} (${this.coneRadius()}″)`, remove: () => this.removeSearchChip('cone_search') });
    }

    return chips;
  });

  removeSearchChip(key: string) {
    switch (key) {
      case 'date_obs':
        this.updateFilter('date_obs_from', null);
        this.updateFilter('date_obs_to', null);
        break;
      case 'oca_jd':
        this.updateFilter('oca_jd_from', null);
        this.updateFilter('oca_jd_to', null);
        break;
      case 'exptime':
        this.updateFilter('exptime_from', null);
        this.updateFilter('exptime_to', null);
        break;
      case 'jd':
        this.updateFilter('jd_from', null);
        this.updateFilter('jd_to', null);
        break;
      case 'cone_search':
        this.coneSearchExpanded.set(false);
        this.coneCoordinates.set('');
        break;
      case 'object':
        this.updateFilter('object', null);
        this.objectQuery.set('');
        break;
      case 'pi':
        this.updateFilter('pi', null);
        this.piQuery.set('');
        break;
      case 'sciprog':
        this.updateFilter('sciprog', null);
        this.sciprogQuery.set('');
        break;
      case 'filter':
        this.updateFilter('filter', null);
        this.filterQuery.set('');
        break;
      default:
        this.updateFilter(key as keyof SearchFilters, null);
    }
    this.search();
  }

  toggleFileTypeFilter(ft: string) {
    this.filters.update(f => {
      const current = f.file_types ?? [];
      const next = current.includes(ft) ? current.filter(t => t !== ft) : [...current, ft];
      return { ...f, file_types: next.length ? next : null };
    });
  }

  async onTelescopeChange(telescope: string) {
    this.updateFilter('telescop', telescope);
    const filterList = await this.ocadbService.fetchTelescopeFilters(telescope || 'all');
    this.availableFilters.set(filterList);
    const currentFilter = this.filters().filter?.[0];
    if (currentFilter && !filterList.includes(currentFilter)) {
      this.filters.update(f => ({ ...f, filter: null }));
      this.filterQuery.set('');
    }
  }

  switchDateRangeMode(mode: 'date' | 'oca_jd') {
    if (this.dateRangeMode() === mode) return;
    const f = this.filters();
    const wasActive = mode === 'date'
      ? (f.oca_jd_from != null || f.oca_jd_to != null)
      : !!(f.date_obs_from || f.date_obs_to);
    this.dateRangeMode.set(mode);
    if (mode === 'date') {
      this.updateFilter('oca_jd_from', null);
      this.updateFilter('oca_jd_to', null);
    } else {
      this.updateFilter('date_obs_from', '');
      this.updateFilter('date_obs_to', '');
    }
    if (wasActive) this.search();
  }

  get obsNameMode(): boolean {
    return !!this.filters().obs_name || this.obsNameFocused();
  }

  get otherFiltersActive(): boolean {
    if (this.otherFieldsFocused()) return true;
    const f = this.filters();
    return !!(f.telescop || f.object || f.imagetyp || f.obstype ||
      f.filter?.length || f.date_obs_from || f.date_obs_to ||
      f.pi || f.sciprog || f.jd_from != null || f.jd_to != null ||
      f.oca_jd_from != null || f.oca_jd_to != null ||
      f.file_types?.length || this.coneCoordinates().trim() !== '' || this.coneSearchExpanded());
  }


  async search() {
    if (!this.ocadbService.isAuthenticated()) return;

    this.hasSearched.set(true);
    this.showFilters.set(false);

    if (this.obsNameMode) {
      this.ocadbService.loading.set(true);
      const obs = await this.ocadbService.fetchObservationByName(this.filters().obs_name!);
      this.ocadbService.loading.set(false);
      this.ocadbService.isInitialLoad.set(false);
      const results = obs ? [obs] : [];
      this.displayedObservations.set(results);
      this.ocadbService.pagination.update(p => ({ ...p, total: results.length, totalCapped: false, page: 1 }));
      this.loadDropdowns();
      this.syncSearchUrl();
      return;
    }

    this.coneSearchError.set(null);

    const coordinates = this.coneCoordinates().trim();
    const cone_search = (this.coneSearchExpanded() && coordinates) ? {
      coordinates,
      arc_seconds: this.coneRadius(),
      epoch: this.coneEpoch() || '2000.0'
    } : null;

    this.ocadbService.pagination.update(p => ({ ...p, page: 1 }));
    const baseFilters = this.coneSearchExpanded() ? { ...this.filters(), object: null } : this.filters();
    const results = await this.ocadbService.searchObservations({ ...baseFilters, cone_search }, 1, this.getSortExpr());
    this.ocadbService.isInitialLoad.set(false);
    if (cone_search && this.ocadbService.error()?.includes('Invalid search')) {
      this.coneSearchError.set('Not a valid RA/Dec pair.');
      this.ocadbService.error.set(null);
    }
    this.displayedObservations.set(results);
    this.loadDropdowns();
    this.syncSearchUrl();
  }

  get totalPages(): number {
    const pag = this.ocadbService.pagination();
    return Math.max(1, Math.ceil(pag.total / pag.pageSize));
  }

  get visiblePages(): (number | null)[] {
    const total = this.totalPages;
    const current = this.ocadbService.pagination().page;
    const shown = new Set<number>();
    shown.add(1);
    shown.add(total);
    for (let p = Math.max(1, current - 1); p <= Math.min(total, current + 1); p++) shown.add(p);
    const sorted = [...shown].sort((a, b) => a - b);
    const result: (number | null)[] = [];
    for (let i = 0; i < sorted.length; i++) {
      if (i > 0 && sorted[i] - sorted[i - 1] > 1) result.push(null);
      result.push(sorted[i]);
    }
    return result;
  }

  async goToPage(page: number) {
    if (page < 1 || page > this.totalPages) return;
    await this.fetchObservationsPage(page);
    this.syncSearchUrl();
  }

  /** The actual page fetch, shared by goToPage() (which guards against an out-of-range
   * page using the already-known totalPages) and restoreStateFromUrl() (which can't use
   * that guard on a cold load — `total` isn't known yet, so totalPages would wrongly
   * read as 1 and reject any page > 1 from the URL). */
  private async fetchObservationsPage(page: number) {
    const coordinates = this.coneCoordinates().trim();
    const cone_search = (this.coneSearchExpanded() && coordinates) ? {
      coordinates,
      arc_seconds: this.coneRadius(),
      epoch: this.coneEpoch() || '2000.0'
    } : null;
    const baseFilters = this.coneSearchExpanded() ? { ...this.filters(), object: null } : this.filters();
    const results = await this.ocadbService.searchObservations({ ...baseFilters, cone_search }, page, this.getSortExpr());
    this.ocadbService.isInitialLoad.set(false);
    this.displayedObservations.set(results);
  }

  startPageEdit() {
    this.pageInputValue.set(String(this.ocadbService.pagination().page));
    this.editingPage.set(true);
    setTimeout(() => this.pageInputRef?.nativeElement.focus(), 0);
  }

  async commitPageEdit() {
    const p = parseInt(this.pageInputValue(), 10);
    this.editingPage.set(false);
    if (!isNaN(p)) await this.goToPage(p);
  }

  toggleObsSelection(id: string) {
    const isSelected = this.selectedObsIds().has(id);
    const currentPage = this.ocadbService.pagination().page;
    this.selectedObsIds.update(set => {
      const next = new Set(set);
      isSelected ? next.delete(id) : next.add(id);
      return next;
    });
    this.selectionPageMap.update(m => {
      const next = new Map(m);
      isSelected ? next.delete(id) : next.set(id, currentPage);
      return next;
    });
  }

  private _dragSelectActive = false;
  private _dragSelectMode: 'select' | 'deselect' = 'select';

  private _applyDragSelect(obsId: string) {
    const currentPage = this.ocadbService.pagination().page;
    this.selectedObsIds.update(set => {
      const next = new Set(set);
      this._dragSelectMode === 'select' ? next.add(obsId) : next.delete(obsId);
      return next;
    });
    this.selectionPageMap.update(m => {
      const next = new Map(m);
      this._dragSelectMode === 'select' ? next.set(obsId, currentPage) : next.delete(obsId);
      return next;
    });
  }

  startDragSelect(obsId: string, event: MouseEvent | TouchEvent) {
    event.stopPropagation();
    event.preventDefault();
    this._dragSelectActive = true;
    this._dragSelectMode = this.selectedObsIds().has(obsId) ? 'deselect' : 'select';
    this._applyDragSelect(obsId);

    const onTouchMove = (e: TouchEvent) => {
      e.preventDefault();
      const t = e.touches[0];
      const el = document.elementFromPoint(t.clientX, t.clientY)?.closest('[data-obs-id]');
      if (el) this._applyDragSelect(el.getAttribute('data-obs-id')!);
    };
    const onUp = () => {
      this._dragSelectActive = false;
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('touchend', onUp);
      document.removeEventListener('touchmove', onTouchMove);
    };
    document.addEventListener('mouseup', onUp);
    document.addEventListener('touchend', onUp);
    document.addEventListener('touchmove', onTouchMove, { passive: false });
  }

  onDragSelectEnter(obsId: string) {
    if (this._dragSelectActive) this._applyDragSelect(obsId);
  }

  allOnPageSelected(): boolean {
    const obs = this.displayedObservations();
    return obs.length > 0 && obs.every(o => o._id && this.selectedObsIds().has(o._id));
  }

  toggleSelectAll() {
    const currentPage = this.ocadbService.pagination().page;
    const ids = this.displayedObservations().map(o => o._id).filter((id): id is string => !!id);
    const allSelected = ids.every(id => this.selectedObsIds().has(id));
    this.selectedObsIds.update(set => {
      const next = new Set(set);
      if (allSelected) ids.forEach(id => next.delete(id));
      else ids.forEach(id => next.add(id));
      return next;
    });
    this.selectionPageMap.update(m => {
      const next = new Map(m);
      if (allSelected) ids.forEach(id => next.delete(id));
      else ids.forEach(id => next.set(id, currentPage));
      return next;
    });
  }

  clearSelection() {
    this.selectedObsIds.set(new Set());
    this.selectionPageMap.set(new Map());
  }

  async goToNearestSelectionBefore() {
    const currentPage = this.ocadbService.pagination().page;
    const selected = this.selectedObsIds();
    const pages = [...this.selectionPageMap().entries()]
      .filter(([id, page]) => selected.has(id) && page < currentPage)
      .map(([, page]) => page);
    if (pages.length) await this.goToPage(Math.max(...pages));
  }

  async goToNearestSelectionAfter() {
    const currentPage = this.ocadbService.pagination().page;
    const selected = this.selectedObsIds();
    const pages = [...this.selectionPageMap().entries()]
      .filter(([id, page]) => selected.has(id) && page > currentPage)
      .map(([, page]) => page);
    if (pages.length) await this.goToPage(Math.min(...pages));
  }

  openDownloadDialog() {
    this.downloadMode.set('script');
    this.downloadForCurrentUser.set(true);
    this.downloadCustomUsername.set('');
    this.downloadIncludeCalibration.set(false);
    this.downloadFileTypes.set(new Set(this.DEFAULT_DOWNLOAD_FILE_TYPES));
    this.tabularExportFormat.set('ecsv');
    this.showDownloadDialog.set(true);
  }

  /** Plain, predictable toggle — no boxes checked means "no filter" (all types), and
   * checking one just adds it to the filter. See selectedFileTypes(). `target` lets
   * both the Download and Request Files dialogs share this against their own signal. */
  toggleDownloadFileType(type: string, target: WritableSignal<Set<string>> = this.downloadFileTypes) {
    target.update(set => {
      const next = new Set(set);
      next.has(type) ? next.delete(type) : next.add(type);
      return next;
    });
  }

  /** undefined means "all file types" (no filter) — true both when nothing is checked
   * and, after calibration-visibility filtering, when a checked type is currently hidden. */
  private selectedFileTypes(types: Set<string>, includeCalibration: boolean): string[] | undefined {
    const selectedTypes = [...types].filter(t => includeCalibration || !this.DOWNLOAD_CALIB_TYPES.has(t));
    return selectedTypes.length === 0 ? undefined : selectedTypes;
  }

  private selectedDownloadFileTypes(): string[] | undefined {
    return this.selectedFileTypes(this.downloadFileTypes(), this.downloadIncludeCalibration());
  }

  async executeDownloadScript() {
    const ids = [...this.selectedObsIds()];
    if (!ids.length) return;
    const username = this.downloadForCurrentUser()
      ? (this.ocadbService.currentUser() ?? undefined)
      : this.downloadCustomUsername().trim() || undefined;
    this.scriptLoading.set(true);
    this.showDownloadDialog.set(false);
    const includeCalib = this.downloadIncludeCalibration();
    await this.ocadbService.downloadScript(ids, username, includeCalib, this.selectedDownloadFileTypes());
    this.scriptLoading.set(false);
  }

  async executeFilepathsExport() {
    const ids = [...this.selectedObsIds()];
    if (!ids.length) return;
    this.filepathsLoading.set(true);
    this.showDownloadDialog.set(false);
    const includeCalib = this.downloadIncludeCalibration();
    await this.ocadbService.exportFilepaths(ids, includeCalib, this.selectedDownloadFileTypes());
    this.filepathsLoading.set(false);
  }

  /** null = act on the bulk selection (selectedObsIds()); a string = scoped to just
   * that one observation, set when the dialog is opened from the observation modal. */
  requestFilesSingleObsId = signal<string | null>(null);
  requestFilesTargetCount = computed(() => this.requestFilesSingleObsId() ? 1 : this.selectedObsIds().size);

  /** Whether the currently-open observation has any file not in the cloud yet, directly
   * linked or among its (already-loaded) source/calibration files — gates the modal's own
   * "Request files" button, distinct from the bulk one in the results bottom bar. Files
   * still only at the observatory count too: a moderator approves them in advance and
   * they are uploaded once they reach CAMK. */
  observationHasFilesToRequest = computed(() => {
    const obs = this.selectedObservation();
    if (!obs) return false;
    const notInCloud = (f: FitsFile) => f.file_status?.cloud?.status !== 'stored';
    return obs.files.some(notInCloud) || this.calibrationFiles().some(notInCloud);
  });

  openRequestFilesDialog() {
    this.requestFilesSingleObsId.set(null);
    this.requestFilesIncludeCalibration.set(false);
    this.requestFilesTypes.set(new Set(this.DEFAULT_DOWNLOAD_FILE_TYPES));
    this.showRequestFilesDialog.set(true);
  }

  openRequestFilesDialogForObservation(obsId: string) {
    this.requestFilesSingleObsId.set(obsId);
    this.requestFilesIncludeCalibration.set(false);
    this.requestFilesTypes.set(new Set(this.DEFAULT_DOWNLOAD_FILE_TYPES));
    this.showRequestFilesDialog.set(true);
  }

  async executeRequestFiles() {
    const singleObsId = this.requestFilesSingleObsId();
    const ids = singleObsId ? [singleObsId] : [...this.selectedObsIds()];
    if (!ids.length) return;
    this.requestFilesLoading.set(true);
    this.showRequestFilesDialog.set(false);
    const includeCalib = this.requestFilesIncludeCalibration();
    const fileTypes = this.selectedFileTypes(this.requestFilesTypes(), includeCalib);
    const count = await this.ocadbService.requestFiles(ids, includeCalib, fileTypes);
    if (count !== null) {
      this.ocadbService.lastRequestInfo.set('Files requested.');
      const openObsId = this.selectedObservation()?._id;
      if (openObsId && ids.includes(openObsId)) await this.refreshModalFileStatuses(openObsId);
    }
    this.requestFilesLoading.set(false);
  }

  /** Re-fetches the observation modal's file statuses right away (direct files,
   * calibration files and, if open, the lineage graph) rather than waiting for the
   * 10s poll — used after an action that changes them, like requesting files. The
   * statuses come from the server rather than being set optimistically, since which
   * files a request actually flips depends on server-side rules. */
  private async refreshModalFileStatuses(obsId: string) {
    this.calibrationRefreshTick.update(t => t + 1);
    const lineage = this.selectedLineage();
    await Promise.all([
      this.refreshSelectedObservation(obsId),
      lineage ? this.fetchLineageFileStatuses(Object.keys(lineage.nodes)) : Promise.resolve(),
    ]);
  }

  private async refreshSelectedObservation(obsId: string) {
    const fresh = await this.ocadbService.fetchObservationById(obsId);
    if (!fresh) return;
    if (this.selectedObservation()?._id !== obsId) return;
    this.selectedObservation.set(fresh);
    this.displayedObservations.update(list =>
      list.map(o => o._id === fresh._id ? fresh : o)
    );
  }

  async exportTabularData() {
    const ids = [...this.selectedObsIds()];
    if (!ids.length) return;
    this.tabularExportLoading.set(true);
    this.showDownloadDialog.set(false);
    const coordFormat = this.coordMode() === 'SX' ? 'sexagesimal' : 'deg';
    await this.ocadbService.exportTabularData(ids, this.tabularExportFormat(), coordFormat);
    this.tabularExportLoading.set(false);
  }

  /** A "files ready" mail link (?request=R-…&get=downloader): fetch that request's
   * downloader once logged in. Runs before the URL state is restored, so the link's
   * parameters are gone from the address bar by then. */
  private handleRequestLink() {
    const link = consumeRequestLink();
    if (link) this.ocadbService.downloadRequestScript(link.requestId);
  }

  /** Moderators' Download requests view (top-bar button). */
  showDownloadRequests = signal(false);

  /** Opens an observation over the Download requests view; closing it returns there. */
  async openObservationFromRequest(obsName: string) {
    await this.openObservationByName(obsName);
    this.syncModalUrl();
  }

  private scrollDropdownItem(key: string, index: number) {
    queueMicrotask(() => {
      const container = document.querySelector(`[data-dropdown="${key}"]`);
      if (!container) return;
      const items = container.querySelectorAll<HTMLElement>('button');
      items[index]?.scrollIntoView({ block: 'nearest' });
    });
  }

  onTelescopeKeydown(event: KeyboardEvent) {
    const list = this.telescopes();
    const total = list.length + 1; // +1 for "All"
    const idx = this.telescopeHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.telescopeDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.telescopeHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('telescope', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.telescopeDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.telescopeHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('telescope', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.telescopeDropdownOpen() && idx >= 0) {
        if (idx === 0) {
          this.onTelescopeChange('');
        } else {
          this.onTelescopeChange(list[idx - 1]);
        }
        this.telescopeDropdownOpen.set(false);
        this.search();
      } else {
        this.telescopeDropdownOpen.set(!this.telescopeDropdownOpen());
      }
      this.telescopeHighlightedIndex.set(-1);
    } else if (event.key === 'Escape') {
      this.telescopeDropdownOpen.set(false);
      this.telescopeHighlightedIndex.set(-1);
    }
  }

  onObsTypeKeydown(event: KeyboardEvent) {
    const list = this.obsTypes();
    const total = list.length + 1; // +1 for "All"
    const idx = this.obsTypeHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.obsTypeDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.obsTypeHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('obstype', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.obsTypeDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.obsTypeHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('obstype', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.obsTypeDropdownOpen() && idx >= 0) {
        if (idx === 0) {
          this.updateFilter('obstype', '');
          this.updateFilter('imagetyp', '');
        } else {
          const t = list[idx - 1];
          this.updateFilter('obstype', t);
          if (t !== 'calib') this.updateFilter('imagetyp', '');
        }
        this.obsTypeDropdownOpen.set(false);
        this.search();
      } else {
        this.obsTypeDropdownOpen.set(!this.obsTypeDropdownOpen());
      }
      this.obsTypeHighlightedIndex.set(-1);
    } else if (event.key === 'Escape') {
      this.obsTypeDropdownOpen.set(false);
      this.obsTypeHighlightedIndex.set(-1);
    }
  }

  onImageTypKeydown(event: KeyboardEvent) {
    const list = this.filteredImageTypes();
    const total = list.length + 1; // +1 for "All"
    const idx = this.imageTypHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.imageTypDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.imageTypHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('imagetyp', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.imageTypDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.imageTypHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('imagetyp', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.imageTypDropdownOpen() && idx >= 0) {
        if (idx === 0) {
          this.updateFilter('imagetyp', '');
        } else {
          this.updateFilter('imagetyp', list[idx - 1]);
        }
        this.imageTypDropdownOpen.set(false);
        this.search();
      } else {
        this.imageTypDropdownOpen.set(!this.imageTypDropdownOpen());
      }
      this.imageTypHighlightedIndex.set(-1);
    } else if (event.key === 'Escape') {
      this.imageTypDropdownOpen.set(false);
      this.imageTypHighlightedIndex.set(-1);
    }
  }

  onObjectKeydown(event: KeyboardEvent) {
    const list = this.filteredObjects();
    const hasAll = !this.objectQuery();
    const total = list.length + (hasAll ? 1 : 0);
    const idx = this.objectHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.objectDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.objectHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('object', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.objectDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.objectHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('object', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.objectDropdownOpen() && idx >= 0) {
        const allOffset = hasAll ? 1 : 0;
        if (hasAll && idx === 0) {
          this.objectQuery.set('');
          this.updateFilter('object', '');
        } else {
          const selected = list[idx - allOffset];
          const label = selected.first_alias ?? selected.canonized_name ?? '';
          this.objectQuery.set(label);
          this.updateFilter('object', label);
        }
      } else if (list.length === 1) {
        const label = list[0].first_alias ?? list[0].canonized_name ?? '';
        this.objectQuery.set(label);
        this.updateFilter('object', label);
      }
      this.objectHighlightedIndex.set(-1);
      this.objectDropdownOpen.set(false);
      (event.target as HTMLElement).blur();
      this.search();
    } else if (event.key === 'Escape') {
      this.objectDropdownOpen.set(false);
      this.objectHighlightedIndex.set(-1);
    }
  }

  onObjectFocus() {
    if (this.coneSearchExpanded()) {
      this.coneSearchExpanded.set(false);
    }
    this.otherFieldsFocused.set(true);
    this.objectDropdownOpen.set(true);
  }

  async toggleConeSearch() {
    if (this.coneSearchExpanded()) {
      const wasActive = this.coneCoordinates().trim() !== '' || !!this.filters().object;
      this.coneSearchExpanded.set(false);
      if (wasActive) this.search();
    } else {
      const currentObject = this.filters().object ?? null;
      const alreadyHasCoords = this.coneCoordinates().trim() !== '';
      const objectChanged = currentObject !== this._coneObjectKey;
      this.coneSearchExpanded.set(true);
      if (currentObject && (!alreadyHasCoords || objectChanged)) {
        if (objectChanged) { this.coneCoordinates.set(''); }
        const match = this.objects().find(
          o => (o.first_alias ?? o.canonized_name) === currentObject || o.canonized_name === currentObject
        );
        if (match?.ra != null && match?.dec != null) {
          this.coneCoordinates.set(`${match.ra}, ${match.dec}`);
          this._coneObjectKey = currentObject;
        }
      }
      if (currentObject || alreadyHasCoords) this.search();
    }
  }

  onPiKeydown(event: KeyboardEvent) {
    const list = this.filteredPis();
    const hasAll = !this.piQuery();
    const total = list.length + (hasAll ? 1 : 0);
    const idx = this.piHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.piDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.piHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('pi', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.piDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.piHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('pi', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.piDropdownOpen() && idx >= 0) {
        const allOffset = hasAll ? 1 : 0;
        if (hasAll && idx === 0) {
          this.piQuery.set('');
          this.updateFilter('pi', '');
        } else {
          const selected = list[idx - allOffset];
          this.piQuery.set(selected);
          this.updateFilter('pi', selected);
        }
      } else if (list.length === 1) {
        this.piQuery.set(list[0]);
        this.updateFilter('pi', list[0]);
      }
      this.piHighlightedIndex.set(-1);
      this.piDropdownOpen.set(false);
      (event.target as HTMLElement).blur();
      this.search();
    } else if (event.key === 'Escape') {
      this.piDropdownOpen.set(false);
      this.piHighlightedIndex.set(-1);
    }
  }

  onSciprogKeydown(event: KeyboardEvent) {
    const list = this.filteredSciprogs();
    const hasAll = !this.sciprogQuery();
    const total = list.length + (hasAll ? 1 : 0);
    const idx = this.sciprogHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.sciprogDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.sciprogHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('sciprog', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.sciprogDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.sciprogHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('sciprog', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.sciprogDropdownOpen() && idx >= 0) {
        const allOffset = hasAll ? 1 : 0;
        if (hasAll && idx === 0) {
          this.sciprogQuery.set('');
          this.updateFilter('sciprog', '');
        } else {
          const selected = list[idx - allOffset];
          this.sciprogQuery.set(selected);
          this.updateFilter('sciprog', selected);
        }
      } else if (list.length === 1) {
        this.sciprogQuery.set(list[0]);
        this.updateFilter('sciprog', list[0]);
      }
      this.sciprogHighlightedIndex.set(-1);
      this.sciprogDropdownOpen.set(false);
      (event.target as HTMLElement).blur();
      this.search();
    } else if (event.key === 'Escape') {
      this.sciprogDropdownOpen.set(false);
      this.sciprogHighlightedIndex.set(-1);
    }
  }

  onFilterKeydown(event: KeyboardEvent) {
    const list = this.filteredAvailableFilters();
    const hasAll = !this.filterQuery();
    const total = list.length + (hasAll ? 1 : 0);
    const idx = this.filterHighlightedIndex();

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.filterDropdownOpen.set(true);
      const newIdx = idx < total - 1 ? idx + 1 : 0;
      this.filterHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('filter', newIdx);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.filterDropdownOpen.set(true);
      const newIdx = idx > 0 ? idx - 1 : total - 1;
      this.filterHighlightedIndex.set(newIdx);
      this.scrollDropdownItem('filter', newIdx);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (this.filterDropdownOpen() && idx >= 0) {
        const allOffset = hasAll ? 1 : 0;
        if (hasAll && idx === 0) {
          this.filterQuery.set('');
          this.filters.update(f => ({ ...f, filter: null }));
        } else {
          const selected = list[idx - allOffset];
          this.filterQuery.set(selected);
          this.filters.update(f => ({ ...f, filter: [selected] }));
        }
      } else if (list.length === 1) {
        this.filterQuery.set(list[0]);
        this.filters.update(f => ({ ...f, filter: [list[0]] }));
      }
      this.filterHighlightedIndex.set(-1);
      this.filterDropdownOpen.set(false);
      (event.target as HTMLElement).blur();
      this.search();
    } else if (event.key === 'Escape') {
      this.filterDropdownOpen.set(false);
      this.filterHighlightedIndex.set(-1);
    }
  }

  onObjectSelected() {
    this.coneCoordinates.set('');
    this._coneObjectKey = null;
  }

  clearObjectFilter() {
    this.objectQuery.set('');
    this.updateFilter('object', '');
    this.objectDropdownOpen.set(false);
    this.coneCoordinates.set('');
    this._coneObjectKey = null;
  }

  toggleSort(col: string) {
    const current = this.sortExpr();
    if (current?.col !== col) {
      this.sortExpr.set({ col, dir: 1 });
    } else if (current.dir === 1) {
      this.sortExpr.set({ col, dir: -1 });
    } else {
      this.sortExpr.set(null);
    }
    this.search();
  }

  private getSortExpr(): Record<string, 1 | -1> | null {
    const s = this.sortExpr();
    return s ? { [s.col]: s.dir } : null;
  }

  clearFilters() {
    this.filters.set({});
    this.sortExpr.set(null);
    this._coneObjectKey = null;
    this.availableFilters.set([]);
    this.objectQuery.set('');
    this.piQuery.set('');
    this.sciprogQuery.set('');
    this.filterQuery.set('');
    this.coneSearchExpanded.set(false);
    this.dateRangeMode.set('date');
    this.coneCoordinates.set('');
    this.coneRadius.set(60);
    this.coneEpoch.set('2000.0');
    this.coneSearchError.set(null);
    this.search();
  }

  resetToHome() {
    this.selectedObsIds.set(new Set());
    this.selectionPageMap.set(new Map());
    this.selectedObservation.set(null);
    this.filesLoading.set(false);
    this.clearFilters();
  }

  coordMode = signal<'DEG' | 'SX'>('DEG');

  readonly FIELD_DEFS: Record<string, { label: string }> = {
    'TELESCOP':  { label: 'Telescope' },
    'DATE-OBS':  { label: 'Date-Obs' },
    'FILTER':    { label: 'Filter' },
    'EXPTIME':   { label: 'Exp Time' },
    'AIRMASS':   { label: 'Airmass' },
    'PI':        { label: 'PI' },
    'SCIPROG':   { label: 'Sci Prog' },
    'INSTRUME':  { label: 'Instrument' },
    'RA':        { label: 'RA / Dec' },
    'RA_TEL':    { label: 'Telescope RA / Dec' },
    'OBSTYPE':   { label: 'Obs Type' },
    'IMAGETYP':  { label: 'Image Type' },
  };

  private readonly FIELD_ALIASES: Record<string, string> = {
    'DEC': 'RA',
    'DEC_TEL': 'RA_TEL',
  };

  pinnedFields = computed(() => {
    const pinned = new Set(this.ocadbService.viewerConf().pinnedFields);
    if (pinned.has('RA')) pinned.add('DEC');
    if (pinned.has('RA_TEL')) pinned.add('DEC_TEL');
    return pinned;
  });
  fieldOrder = computed(() => this.ocadbService.viewerConf().fieldOrder);
  visibleFields = computed(() => {
    const pinned = this.pinnedFields();
    return this.fieldOrder().filter(k => pinned.has(k) && !this.FIELD_ALIASES[k]);
  });

  dragKey = signal<string | null>(null);
  dragOverKey = signal<string | null>(null);
  dragOverEnd = signal(false);
  dragHandleActive = signal(false);
  private _globalDragOverHandler: ((e: DragEvent) => void) | null = null;
  private _globalDropHandler: ((e: DragEvent) => void) | null = null;

  togglePin(key: string) {
    const canonical = this.FIELD_ALIASES[key] ?? key;
    const conf = this.ocadbService.viewerConf();
    const pinned = new Set(conf.pinnedFields);
    const fieldOrder = [...conf.fieldOrder];
    if (pinned.has(canonical)) {
      pinned.delete(canonical);
    } else {
      pinned.add(canonical);
      if (!fieldOrder.includes(canonical)) fieldOrder.push(canonical);
    }
    this.ocadbService.saveViewerConf({ ...conf, pinnedFields: [...pinned], fieldOrder });
  }

  onDragStart(event: DragEvent, key: string) {
    this.dragKey.set(key);
    event.dataTransfer?.setData('text/plain', key);
    const el = event.currentTarget as HTMLElement;
    const ghost = el.cloneNode(true) as HTMLElement;
    ghost.style.opacity = '0.5';
    ghost.style.position = 'fixed';
    ghost.style.top = '-1000px';
    ghost.style.width = el.offsetWidth + 'px';
    document.body.appendChild(ghost);
    event.dataTransfer?.setDragImage(ghost, event.offsetX, event.offsetY);
    setTimeout(() => document.body.removeChild(ghost), 0);

    this._globalDragOverHandler = (e: DragEvent) => {
      e.preventDefault();
      this._updateDragIndicator(e.clientY);
    };
    this._globalDropHandler = (e: DragEvent) => {
      e.preventDefault();
      this._executeDrop();
    };
    document.addEventListener('dragover', this._globalDragOverHandler);
    document.addEventListener('drop', this._globalDropHandler);
  }

  private _updateDragIndicator(clientY: number) {
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-drag-key]'));
    if (!rows.length) return;
    if (clientY > rows[rows.length - 1].getBoundingClientRect().bottom) {
      this.dragOverKey.set(null);
      this.dragOverEnd.set(true);
      return;
    }
    for (const row of rows) {
      if (clientY <= row.getBoundingClientRect().bottom) {
        this.dragOverKey.set(row.dataset['dragKey'] ?? null);
        this.dragOverEnd.set(false);
        return;
      }
    }
  }

  private _executeDrop() {
    const sourceKey = this.dragKey();
    const targetKey = this.dragOverKey();
    const isEnd = this.dragOverEnd();
    this.dragKey.set(null);
    this.dragOverKey.set(null);
    this.dragOverEnd.set(false);
    if (!sourceKey) return;
    const conf = this.ocadbService.viewerConf();
    const order = [...conf.fieldOrder];
    const fromIdx = order.indexOf(sourceKey);
    if (fromIdx === -1) return;
    order.splice(fromIdx, 1);
    if (isEnd) {
      const pinned = new Set(conf.pinnedFields);
      let lastPinnedIdx = -1;
      for (let i = order.length - 1; i >= 0; i--) {
        if (pinned.has(order[i])) { lastPinnedIdx = i; break; }
      }
      order.splice(lastPinnedIdx + 1, 0, sourceKey);
    } else if (targetKey && targetKey !== sourceKey) {
      const toIdx = order.indexOf(targetKey);
      if (toIdx === -1) return;
      order.splice(toIdx, 0, sourceKey);
    } else {
      return;
    }
    this.ocadbService.saveViewerConf({ ...conf, fieldOrder: order });
  }

  onContainerDragOver(event: DragEvent) {
    event.preventDefault();
  }

  onContainerDragLeave(_event: DragEvent) {}

  onContainerDrop(event: DragEvent) {
    event.preventDefault();
    event.stopPropagation();
    this._executeDrop();
  }

  onDragEnd() {
    if (this._globalDragOverHandler) {
      document.removeEventListener('dragover', this._globalDragOverHandler);
      this._globalDragOverHandler = null;
    }
    if (this._globalDropHandler) {
      document.removeEventListener('drop', this._globalDropHandler);
      this._globalDropHandler = null;
    }
    this.dragKey.set(null);
    this.dragOverKey.set(null);
    this.dragOverEnd.set(false);
    this.dragHandleActive.set(false);
  }

  getFileCloudStatus(file: FitsFile): 'stored' | 'storing' | 'none' | 'other' {
    const cloud = file?.file_status?.cloud;
    if (!cloud) return 'none';
    if (cloud.status === 'stored' && cloud.ready) return 'stored';
    if (['storing', 'queued', 'scheduled', 'requested'].includes(cloud.status)) return 'storing';
    if (cloud.status === 'not_stored' || cloud.status === 'deleted') return 'none';
    return 'other';
  }

  getFileBadgeClass(file: FitsFile): string {
    return this.getFileBadgeClassByType(file.file_class);
  }

  getFileBadgeClassByType(fileClass: string): string {
    if (!fileClass) return 'bg-space-800 text-slate-400 border-slate-600/50';
    const stored = this.searchTags().find(t => t.tag_name === fileClass)?.tag_color;
    if (stored) return stored;
    return this.pickColorForTag(fileClass);
  }

  getFileLabel(file: FitsFile): string {
    return this.getFileLabelByType(file.file_class);
  }

  getFileLabelByType(fileClass: string): string {
    if (!fileClass) return '?';
    const labels: Record<string, string> = {
      raw: 'RAW', zdf: 'ZDF', master: 'MASTER', source: 'SRC', tmp: 'TMP', test: 'TEST', metadata: 'meta'
    };
    return labels[fileClass] ?? fileClass.toUpperCase();
  }

  async downloadFile(file: FitsFile) {
    this.downloadingFile.set(true);
    const url = await this.ocadbService.fetchPresignedUrl(file.filename);
    this.downloadingFile.set(false);
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = file.filename;
    a.click();
  }

  async openShare(file: FitsFile) {
    this.shareFile.set(file);
    this.shareUrl.set(null);
    this.shareCopied.set(false);
    this.shareLoading.set(true);
    const url = await this.ocadbService.fetchPresignedUrl(file.filename, this.shareExpiry());
    this.shareLoading.set(false);
    this.shareUrl.set(url);
  }

  getCalibDisplayLabel(file: FitsFile): string {
    const parsed = this.getCalibFileLabel(file.filename);
    const imagetyp = file.image_type?.toLowerCase();
    if (imagetyp && imagetyp !== 'raw') return imagetyp;
    return parsed;
  }

  getCalibFileLabel(filename: string): string {
    const name = filename.split('/').pop() ?? filename;
    const m = /\w{5}.\d{4}_\d{5}(?:_(\w+))?\.(?:fits|fz)/i.exec(name);
    if (!m) return '—';
    return m[1] ?? 'raw';
  }

  /** Colors a Source Files badge by calibration role. Master frames (file_class='master')
   * are always the same blue as the MASTER badge in the Files section, regardless of
   * whether they're a master flat/dark/zero — only the label (still dark/flat/zero, via
   * getCalibDisplayLabel) says which. Non-master dark/flat/zero each get their own color. */
  getCalibBadgeClass(file: FitsFile): string {
    if (file.file_class === 'master') return 'bg-sky-900/40 text-sky-300 border-sky-600/50';
    const label = this.getCalibDisplayLabel(file);
    if (label === 'dark') return 'bg-indigo-950/60 text-indigo-200 border-indigo-700/50';
    if (label === 'flat') return 'bg-amber-950/60 text-amber-200 border-amber-700/50';
    if (label === 'zero') return 'bg-zinc-800/60 text-zinc-300 border-zinc-600/50';
    return 'bg-space-800 text-slate-400 border-slate-600/50';
  }

  closeShare() {
    this.shareFile.set(null);
    this.shareUrl.set(null);
    this.shareCopied.set(false);
  }

  async regenerateShareUrl() {
    const file = this.shareFile();
    if (!file) return;
    this.shareCopied.set(false);
    this.shareLoading.set(true);
    const url = await this.ocadbService.fetchPresignedUrl(file.filename, this.shareExpiry());
    this.shareLoading.set(false);
    this.shareUrl.set(url);
  }

  async copyShareUrl() {
    const url = this.shareUrl();
    if (!url) return;
    await navigator.clipboard.writeText(url);
    this.shareCopied.set(true);
    setTimeout(() => this.shareCopied.set(false), 2000);
  }

  getStorageStatusClass(status: StorageStatusType, ready: boolean): string {
    if (status === 'stored' && ready) return 'text-emerald-400';
    if (['storing', 'queued', 'scheduled', 'requested'].includes(status)) return 'text-amber-400';
    if (status === 'corrupted') return 'text-red-400';
    return 'text-slate-600';
  }

  /** Same status→color mapping as getStorageStatusClass(), as a filled dot background
   * instead of text color — used for the Observatory/Hub hover dots next to the
   * (always-visible) Cloud status in file rows. */
  getStorageStatusDotClass(status: StorageStatusType, ready: boolean): string {
    if (status === 'stored' && ready) return 'bg-emerald-400';
    if (['storing', 'queued', 'scheduled', 'requested'].includes(status)) return 'bg-amber-400';
    if (status === 'corrupted') return 'bg-red-400';
    return 'bg-slate-600';
  }

  private formatSexagesimal(value: number, isRA: boolean): string {
    const total = isRA ? value / 15 : Math.abs(value);
    const sign = (!isRA && value < 0) ? '-' : (isRA ? '' : '+');
    const h = Math.floor(total);
    const mTotal = (total - h) * 60;
    const m = Math.floor(mTotal);
    const s = (mTotal - m) * 60;
    const hStr = String(h).padStart(2, '0');
    const mStr = String(m).padStart(2, '0');
    const sStr = s.toFixed(1).padStart(4, '0');
    return `${sign}${hStr}:${mStr}:${sStr}`;
  }

  formatRA(ra: number | null | undefined): string {
    if (ra == null) return '—';
    return this.coordMode() === 'SX' ? this.formatSexagesimal(ra, true) : ra.toFixed(4);
  }

  formatDec(dec: number | null | undefined): string {
    if (dec == null) return '—';
    return this.coordMode() === 'SX' ? this.formatSexagesimal(dec, false) : dec.toFixed(4);
  }

  getTelescopeColor(telescope: string | null | undefined): string {
    const map: Record<string, string> = { jk15: '#67F4F5', zb08: '#0082E8', wk06: '#14AD4E' };
    return map[telescope?.toLowerCase() ?? ''] ?? '#475569';
  }

  getStorageStatusBgClass(status: StorageStatusType, ready: boolean): string {
    if (status === 'stored' && ready) return 'bg-emerald-400 shadow-[0_0_6px_1px_rgba(52,211,153,0.5)]';
    if (['storing', 'queued', 'scheduled', 'requested'].includes(status)) return 'bg-amber-400 shadow-[0_0_6px_1px_rgba(251,191,36,0.5)]';
    if (status === 'corrupted') return 'bg-red-400 shadow-[0_0_6px_1px_rgba(248,113,113,0.5)]';
    return 'bg-slate-600';
  }

  formatFilesize(bytes: number | null | undefined): string {
    if (bytes == null) return '—';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  sortedFiles(files: FitsFile[]): FitsFile[] {
    const order: Record<string, number> = { zdf: 0, raw: 1 };
    return [...files].sort((a, b) => (order[a.file_class] ?? 2) - (order[b.file_class] ?? 2));
  }

  sortedFileTypes(types: string[]): string[] {
    const order: Record<string, number> = { zdf: 0, raw: 1 };
    return [...types].sort((a, b) => (order[a] ?? 2) - (order[b] ?? 2));
  }

  ocaJd(jd: number | null | undefined): string {
    if (jd == null) return '—';
    return String(Math.floor(jd) % 10000).padStart(4, '0');
  }

  formatOcaJd(val: number | null | undefined): string {
    if (val == null) return '—';
    return String(val).padStart(4, '0');
  }

  hasMetadata(obs: Observation): boolean {
    return obs.metadata != null && Object.keys(obs.metadata).length > 0;
  }

  headerEntries2(header: Record<string, any> | null | undefined): [string, any][] {
    if (!header) return [];
    return Object.entries(header).filter(([, v]) => v != null);
  }

  missingPinnedFields(header: Record<string, any> | null | undefined): string[] {
    const h = header ?? {};
    return this.visibleFields().filter(k => !(k in h));
  }

  private async loadDropdowns() {
    const currentTelescope = this.filters().telescop;
    const [telescopes, imageTypes, obsTypes, objects, pis, sciprogs, filterList, searchTags] = await Promise.all([
      this.ocadbService.fetchValuesList('telescop'),
      this.ocadbService.fetchValuesList('imagetyp'),
      this.ocadbService.fetchValuesList('obstype'),
      this.ocadbService.fetchSearchObjects(),
      this.ocadbService.fetchValuesList('pi'),
      this.ocadbService.fetchValuesList('sciprog'),
      this.ocadbService.fetchTelescopeFilters(currentTelescope || 'all'),
      this.ocadbService.fetchSearchTags(),
    ]);
    this.telescopes.set(telescopes);
    this.imageTypes.set(imageTypes);
    this.obsTypes.set(obsTypes);
    this.objects.set(objects);
    this.pis.set(pis);
    this.sciprogs.set(sciprogs);
    this.availableFilters.set(filterList);
    this.searchTags.set(searchTags);
  }

  private sanitizer = inject(DomSanitizer);

  formatJsonHtml(obj: any): SafeHtml {
    return this.sanitizer.bypassSecurityTrustHtml(this._jsonToHtml(obj, 0));
  }

  private _jsonToHtml(obj: any, indent: number): string {
    const pad = '  '.repeat(indent);
    const inner = '  '.repeat(indent + 1);
    if (obj === null) return `<span style="color:#64748b">null</span>`;
    if (typeof obj === 'boolean') return `<span style="color:#a78bfa">${obj}</span>`;
    if (typeof obj === 'number') return `<span style="color:#fbbf24">${obj}</span>`;
    if (typeof obj === 'string') return `<span style="color:#86efac">"${this._escHtml(obj)}"</span>`;
    if (Array.isArray(obj)) {
      if (!obj.length) return `<span style="color:#94a3b8">[]</span>`;
      const items = obj.map(v => `${inner}${this._jsonToHtml(v, indent + 1)}`).join(`<span style="color:#64748b">,</span>\n`);
      return `<span style="color:#94a3b8">[</span>\n${items}\n${pad}<span style="color:#94a3b8">]</span>`;
    }
    if (typeof obj === 'object') {
      const keys = Object.keys(obj);
      if (!keys.length) return `<span style="color:#94a3b8">{}</span>`;
      const items = keys.map(k =>
        `${inner}<span style="color:#38bdf8">"${this._escHtml(k)}"</span><span style="color:#64748b">: </span>${this._jsonToHtml(obj[k], indent + 1)}`
      ).join(`<span style="color:#64748b">,</span>\n`);
      return `<span style="color:#94a3b8">{</span>\n${items}\n${pad}<span style="color:#94a3b8">}</span>`;
    }
    return this._escHtml(String(obj));
  }

  private _escHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}
