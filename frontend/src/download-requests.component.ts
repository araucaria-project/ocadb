import { Component, OnInit, computed, inject, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  OcadbService, DownloadRequestCounts, DownloadRequestDetail, DownloadRequestFile,
  DownloadRequestRow, DownloadRequestTab, StorageStatusType,
} from './services/ocadb.service';

interface TabDef { key: DownloadRequestTab; label: string; }

/** Moderators' Download requests view: approve uploads to the cloud per request,
 * optionally only some files (unchecked files are declined). */
@Component({
  selector: 'app-download-requests',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './download-requests.component.html'
})
export class DownloadRequestsComponent implements OnInit {
  ocadbService = inject(OcadbService);
  closed = output<void>();
  /** obs_name to open in the app's observation modal, which stacks above this view. */
  openObservation = output<string>();

  readonly tabs: TabDef[] = [
    { key: 'pending', label: 'Pending' },
    { key: 'in_progress', label: 'In progress' },
    { key: 'complete', label: 'Complete' },
    { key: 'declined', label: 'Declined' },
    { key: 'all', label: 'All' },
  ];

  tab = signal<DownloadRequestTab>('pending');
  rows = signal<DownloadRequestRow[]>([]);
  counts = signal<DownloadRequestCounts | null>(null);
  loading = signal(false);
  /** Pending requests ticked for "Approve selected". */
  selected = signal<Set<string>>(new Set());
  bulkApproving = signal(false);
  bulkDeclining = signal(false);
  /** "Decline selected" needs a second click to confirm. */
  confirmBulkDecline = signal(false);

  detail = signal<DownloadRequestDetail | null>(null);
  detailLoading = signal(false);
  /** Files ticked in the open request (only approvable ones can be ticked). */
  checked = signal<Set<string>>(new Set());
  approving = signal(false);
  confirmDecline = signal(false);

  selectableRows = computed(() => this.rows().filter(r => r.state === 'pending'));
  allSelected = computed(() => {
    const ids = this.selectableRows().map(r => r.request_id);
    return ids.length > 0 && ids.every(id => this.selected().has(id));
  });

  approvableFiles = computed(() => (this.detail()?.files ?? []).filter(f => f.approvable));
  checkedCount = computed(() => this.approvableFiles().filter(f => this.checked().has(f.filename)).length);
  checkedNotAtHub = computed(() => this.approvableFiles()
    .filter(f => f.cloud_status === 'not_stored' && this.checked().has(f.filename)).length);
  uncheckedCount = computed(() => this.approvableFiles().length - this.checkedCount());
  checkedBytes = computed(() => this.approvableFiles()
    .filter(f => this.checked().has(f.filename))
    .reduce((sum, f) => sum + (f.filesize ?? 0), 0));

  ngOnInit() {
    this.load();
  }

  async load() {
    this.loading.set(true);
    const [rows, counts] = await Promise.all([
      this.ocadbService.listDownloadRequests(this.tab()),
      this.ocadbService.refreshDownloadRequestCounts(),
    ]);
    if (rows) this.rows.set(rows);
    if (counts) this.counts.set(counts);
    this.selected.set(new Set([...this.selected()].filter(id => rows?.some(r => r.request_id === id && r.state === 'pending'))));
    this.loading.set(false);
  }

  setTab(tab: DownloadRequestTab) {
    if (tab === this.tab()) return;
    this.tab.set(tab);
    this.rows.set([]);
    this.selected.set(new Set());
    this.confirmBulkDecline.set(false);
    this.load();
  }

  toggleSelected(id: string) {
    const next = new Set(this.selected());
    next.has(id) ? next.delete(id) : next.add(id);
    this.selected.set(next);
    this.confirmBulkDecline.set(false);
  }

  toggleAllSelected() {
    this.selected.set(this.allSelected() ? new Set() : new Set(this.selectableRows().map(r => r.request_id)));
    this.confirmBulkDecline.set(false);
  }

  async declineSelected() {
    const ids = [...this.selected()];
    if (!ids.length) return;
    if (!this.confirmBulkDecline()) {
      this.confirmBulkDecline.set(true);
      return;
    }
    this.bulkDeclining.set(true);
    const result = await this.ocadbService.bulkDeclineDownloadRequests(ids);
    this.bulkDeclining.set(false);
    this.confirmBulkDecline.set(false);
    if (result) {
      const skipped = result.skipped.length ? ` ${result.skipped.length} skipped (already handled).` : '';
      this.ocadbService.notice.set(`Declined ${result.declined.length} request(s).${skipped}`);
      this.selected.set(new Set());
      await this.load();
    }
  }

  async approveSelected() {
    const ids = [...this.selected()];
    if (!ids.length) return;
    this.confirmBulkDecline.set(false);
    this.bulkApproving.set(true);
    const result = await this.ocadbService.bulkApproveDownloadRequests(ids);
    this.bulkApproving.set(false);
    if (result) {
      const skipped = result.skipped.length ? ` ${result.skipped.length} skipped (already handled).` : '';
      this.ocadbService.notice.set(`Approved ${result.approved.length} request(s).${skipped}`);
      this.selected.set(new Set());
      await this.load();
    }
  }

  async openDetail(id: string) {
    this.detailLoading.set(true);
    this.confirmDecline.set(false);
    const detail = await this.ocadbService.getDownloadRequest(id);
    this.detailLoading.set(false);
    if (detail) this.showDetail(detail);
  }

  private showDetail(detail: DownloadRequestDetail) {
    this.detail.set(detail);
    this.checked.set(new Set(detail.files.filter(f => f.approvable).map(f => f.filename)));
  }

  closeDetail() {
    this.detail.set(null);
    this.confirmDecline.set(false);
  }

  toggleChecked(file: DownloadRequestFile) {
    if (!file.approvable) return;
    const next = new Set(this.checked());
    next.has(file.filename) ? next.delete(file.filename) : next.add(file.filename);
    this.checked.set(next);
    this.confirmDecline.set(false);
  }

  toggleAllChecked() {
    const all = this.approvableFiles().map(f => f.filename);
    this.checked.set(this.checkedCount() === all.length ? new Set() : new Set(all));
    this.confirmDecline.set(false);
  }

  async approveDetail() {
    const detail = this.detail();
    if (!detail) return;
    // Nothing ticked declines the whole request: ask once more before doing that.
    if (this.approvableFiles().length > 0 && this.checkedCount() === 0 && !this.confirmDecline()) {
      this.confirmDecline.set(true);
      return;
    }
    this.approving.set(true);
    const all = this.uncheckedCount() === 0;
    const updated = await this.ocadbService.approveDownloadRequest(
      detail.request_id, all ? undefined : [...this.checked()]);
    this.approving.set(false);
    this.confirmDecline.set(false);
    if (updated) {
      this.showDetail(updated);
      this.ocadbService.notice.set(updated.state === 'declined'
        ? `Request ${updated.request_id} declined.`
        : `Request ${updated.request_id} approved` + (updated.counts.declined ? `, ${updated.counts.declined} file(s) declined.` : '.'));
      await this.load();
    }
  }

  // ── formatting ────────────────────────────────────────────────────────────

  contents(r: DownloadRequestRow): string {
    const n = r.obs_ids.length;
    const names = r.obs_names.slice(0, 2).join(', ') + (n > 2 ? ` +${n - 2} more` : '');
    const parts = [`${n} observation${n === 1 ? '' : 's'}${n ? ': ' + names : ''}`];
    parts.push(r.file_types?.length ? r.file_types.join(', ') : 'all file types');
    if (r.include_calibration) parts.push('with calibration');
    return parts.join(' · ');
  }

  requester(r: DownloadRequestRow): string {
    return r.owner_full_name ? `${r.owner_full_name} (${r.owner})` : r.owner;
  }

  age(iso: string | null): string {
    if (!iso) return '—';
    const t = new Date(iso.endsWith('Z') || /[+-]\d\d:\d\d$/.test(iso) ? iso : iso + 'Z').getTime();
    const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours} h ago`;
    return `${Math.round(hours / 24)} d ago`;
  }

  date(iso: string | null): string {
    if (!iso) return '—';
    const d = new Date(iso.endsWith('Z') || /[+-]\d\d:\d\d$/.test(iso) ? iso : iso + 'Z');
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }

  bytes(n: number | null | undefined): string {
    if (!n) return '';
    const units = ['B', 'kB', 'MB', 'GB', 'TB'];
    let i = 0, v = n;
    while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
    return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
  }

  /** Segments of the mini status bar, in display order. */
  segments(r: DownloadRequestRow): { cls: string; n: number; label: string }[] {
    const c = r.counts;
    return [
      { cls: 'bg-emerald-500', n: c.in_cloud, label: 'in the cloud' },
      { cls: 'bg-sky-500', n: c.in_flight, label: 'uploading' },
      { cls: 'bg-amber-500', n: c.awaiting, label: 'awaiting approval' },
      { cls: 'bg-slate-500', n: c.not_at_hub, label: 'not at CAMK yet' },
      { cls: 'bg-red-500', n: c.problem + c.missing, label: 'problem' },
      { cls: 'bg-space-700', n: c.declined, label: 'declined' },
    ].filter(s => s.n > 0);
  }

  stateLabel(state: string): string {
    return state === 'approved' ? 'in progress' : state;
  }

  stateClass(state: string): string {
    switch (state) {
      case 'pending': return 'bg-amber-900/30 border-amber-600/40 text-amber-300';
      case 'approved': return 'bg-sky-900/30 border-sky-600/40 text-sky-300';
      case 'complete': return 'bg-emerald-900/30 border-emerald-600/40 text-emerald-300';
      default: return 'bg-space-800 border-space-700 text-slate-400';
    }
  }

  fileStatus(f: DownloadRequestFile, requestState?: string): { label: string; cls: string } {
    if (f.declined) return { label: 'declined', cls: 'text-slate-500 line-through' };
    if (requestState === 'approved' || requestState === 'complete') {
      // Approval covers files not at CAMK yet; the background check queues them on arrival.
      if (f.cloud_status === 'not_stored') return { label: 'approved, uploads when at CAMK', cls: 'text-slate-400' };
      if (f.cloud_status === 'on_demand' || f.cloud_status === 'requested') return { label: 'approved, queuing', cls: 'text-sky-400' };
    }
    const map: Partial<Record<StorageStatusType, { label: string; cls: string }>> = {
      stored: { label: 'in the cloud', cls: 'text-emerald-400' },
      queued: { label: 'approved, queued', cls: 'text-sky-400' },
      scheduled: { label: 'scheduled', cls: 'text-sky-400' },
      storing: { label: 'uploading', cls: 'text-sky-400' },
      requested: { label: 'awaiting approval', cls: 'text-amber-400' },
      on_demand: { label: 'awaiting approval', cls: 'text-amber-400' },
      not_stored: { label: 'not at CAMK yet', cls: 'text-slate-400' },
      deleted: { label: 'deleted', cls: 'text-red-400' },
      corrupted: { label: 'corrupted', cls: 'text-red-400' },
    };
    return (f.cloud_status && map[f.cloud_status]) || { label: f.cloud_status ?? 'missing', cls: 'text-red-400' };
  }

  fileType(f: DownloadRequestFile): string {
    return [f.file_class, f.image_type].filter(Boolean).join(' / ') || '—';
  }
}
