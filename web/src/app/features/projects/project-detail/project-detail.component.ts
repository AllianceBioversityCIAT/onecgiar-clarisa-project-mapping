import { Component, OnInit, inject, signal, computed, effect, untracked } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { CommonModule, DatePipe, CurrencyPipe, TitleCasePipe, Location } from '@angular/common';

// PrimeNG imports
import { CardModule } from 'primeng/card';
import { ButtonModule } from 'primeng/button';
import { TagModule } from 'primeng/tag';
import { ChipModule } from 'primeng/chip';
import { ProgressBarModule } from 'primeng/progressbar';
import { Message } from 'primeng/message';
import { DividerModule } from 'primeng/divider';
import { SkeletonModule } from 'primeng/skeleton';
import { ToastModule } from 'primeng/toast';
import { TableModule } from 'primeng/table';
import { TooltipModule } from 'primeng/tooltip';
import { MessageService } from 'primeng/api';

import { finalize } from 'rxjs/operators';

import { AnaplanBadgeComponent } from '../../../shared/components/anaplan-badge/anaplan-badge.component';
import { ProjectAuditTabComponent } from './project-audit-tab.component';
import { ProjectsService } from '../services/projects.service';
import { ProjectsExportService } from '../services/projects-export.service';
import { MappingsService } from '../../mappings/services/mappings.service';
import { AuthService } from '../../../core/services/auth.service';
import { SettingsService } from '../../admin/settings/settings.service';
import { MAPPING_SESSION_CLOSED_NOTICE } from '../../../core/constants/mapping-session.constants';
import { Project } from '../models/project.model';
import { AllocationSummary, Mapping } from '../../mappings/models/mapping.model';

/**
 * ProjectDetailComponent — read-only view of a single project.
 *
 * Sections:
 *  - General Info (code, name, description)
 *  - Budget & Funding (totals, funding source, funder)
 *  - Timeline (start/end dates)
 *  - Location of Benefit (countries as chips)
 *  - Center (name + acronym)
 *  - Mapping Summary placeholder (Wave 5)
 *
 * Admin users see an "Edit Project" button.
 * Program reps see a "Map to My Program" button.
 * Archived projects display a prominent warning banner.
 */
@Component({
  selector: 'app-project-detail',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    CardModule,
    ButtonModule,
    TagModule,
    ChipModule,
    ProgressBarModule,
    Message,
    DividerModule,
    SkeletonModule,
    ToastModule,
    TableModule,
    TooltipModule,
    AnaplanBadgeComponent,
    ProjectAuditTabComponent,
  ],
  providers: [MessageService, DatePipe, CurrencyPipe, TitleCasePipe],
  templateUrl: './project-detail.component.html',
  styleUrl: './project-detail.component.scss',
})
export class ProjectDetailComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly projectsService = inject(ProjectsService);
  private readonly settingsService = inject(SettingsService);

  /**
   * True when the user arrived here by navigating from the projects list
   * (so the previous history entry is a `/projects?...` URL carrying their
   * filters). Captured at construction from the in-flight navigation, before
   * it's lost. Drives `goBack()`: when true we use `Location.back()` so the
   * browser restores the exact filtered list URL; when false (deep-link /
   * fresh tab / came from elsewhere) we fall back to a plain `/projects`.
   */
  private readonly cameFromProjectsList = (() => {
    const prev = this.router.getCurrentNavigation()?.previousNavigation?.finalUrl?.toString() ?? '';
    // Match the list (`/projects` or `/projects?...`) but NOT another detail
    // page (`/projects/123`) or edit page (`/projects/123/edit`).
    return /^\/projects(\?|$)/.test(prev);
  })();
  private readonly exportService = inject(ProjectsExportService);
  private readonly mappingsService = inject(MappingsService);
  private readonly authService = inject(AuthService);
  private readonly messageService = inject(MessageService);

  constructor() {
    // When the active center OR active program changes while the user is
    // viewing a specific project, decide whether to stay or navigate away:
    //  - center_rep: if the project belongs to a different center, navigate
    //    back to /projects with an info toast.
    //  - program_rep: reload — if the project no longer has a mapping
    //    for the active program the backend will 404 on the next fetch
    //    and the user can pick another project from the list.
    //  - all other roles (admin, unit_admin, workflow_admin): always
    //    accessible — just reload to pick up any scope-bound decoration
    //    (exclusion banner, etc.).
    // The guard short-circuits when project() is null (initial load) so
    // the effect does not interfere with the first fetch triggered by ngOnInit.
    effect(() => {
      // Track both active-scope signals so the effect re-runs on either switch.
      const activeCenterId = this.authService.activeCenterId();
      this.authService.activeProgramId(); // track reactive dependency (program_rep)

      // Read project() without registering it as a reactive dependency.
      // If we tracked project() here it would form a loop: effect fires →
      // reads project() → loadProject() sets project() → re-triggers effect.
      const project = untracked(() => this.project());

      if (!project) return; // initial load in progress — nothing to check yet

      if (this.isCenterRep()) {
        // project.center.id is the owning center of this project.
        if (project.center?.id !== activeCenterId) {
          this.messageService.add({
            severity: 'info',
            summary: 'Center switched',
            detail: 'Returning to the projects list.',
          });
          this.router.navigate(['/projects']);
          return;
        }
      }

      // Accessible in the new scope — reload to refresh any scope-bound
      // data (e.g. the exclusion banner for center_rep, the program-side
      // mapping view for program_rep).
      const id = project.id;
      this.loadProject(id);
    });
  }

  // -----------------------------------------------------------------------
  // Auth
  // -----------------------------------------------------------------------

  readonly isAdmin = this.authService.isAdmin;
  readonly isProgramRep = this.authService.isProgramRep;
  readonly isCenterRep = this.authService.isCenterRep;
  readonly isUnitAdmin = this.authService.isUnitAdmin;
  readonly isWorkflowAdmin = this.authService.isWorkflowAdmin;

  /**
   * True when the current user is allowed to see the Edit History panel.
   * Visible to admin, unit_admin, and workflow_admin.
   */
  readonly canViewAuditHistory = computed(
    () => this.isAdmin() || this.isUnitAdmin() || this.isWorkflowAdmin(),
  );

  /**
   * True when the current user can edit this project's non-Anaplan metadata.
   * Admins and unit admins can edit any project; center_rep is scoped to
   * projects belonging to their own center. Mirrors the backend gate on
   * PATCH /projects/:id/metadata.
   */
  readonly canEditMetadata = computed(() => {
    if (this.isAdmin()) return true;
    // Mapping session closed: non-admins can no longer edit project info.
    if (this.sessionClosed()) return false;
    if (this.isUnitAdmin()) return true;
    if (!this.isCenterRep()) return false;
    const proj = this.project();
    // Scope by the active center (matches the view guard above and the
    // X-Active-Center overlay the backend enforces), not the primary center —
    // otherwise a multi-center rep could only edit projects in centerIds[0].
    const userCenterId = this.authService.effectiveCenterId();
    return !!proj && userCenterId !== null && proj.center?.id === userCenterId;
  });

  // -----------------------------------------------------------------------
  // State
  // -----------------------------------------------------------------------

  /** True when the admin has concluded the mapping session (freezes non-admin edits). */
  readonly sessionClosed = signal(false);

  /** Approved notice text shown in the session-closed banner. */
  readonly sessionClosedNotice = MAPPING_SESSION_CLOSED_NOTICE;

  /**
   * True when the closed session is the only reason this user has no edit
   * button — i.e. they'd be allowed to edit were it open. Drives the notice.
   */
  readonly showSessionClosedNotice = computed(() => {
    if (!this.sessionClosed() || this.isAdmin()) return false;
    if (this.isUnitAdmin()) return true;
    const proj = this.project();
    const centerId = this.authService.effectiveCenterId();
    return (
      this.isCenterRep() && !!proj && centerId !== null && proj.center?.id === centerId
    );
  });

  /** The loaded project, or null while loading / on error. */
  readonly project = signal<Project | null>(null);

  /** True while the project API call is in flight. */
  readonly loading = signal(true);

  /** True when the API returned an error or the project is not found. */
  readonly error = signal(false);

  /** Allocation summary for the review panel. */
  readonly allocationSummary = signal<AllocationSummary | null>(null);

  /** All mappings for this project, used in the review summary table. */
  readonly reviewMappings = signal<Mapping[]>([]);

  /** True while the allocation/review data is being fetched. */
  readonly loadingReview = signal(false);

  /** Expanded rows for the review summary table (rejected rows show reason). */
  readonly expandedRows = signal<Record<string, boolean>>({});

  // -----------------------------------------------------------------------
  // Derived
  // -----------------------------------------------------------------------

  readonly isArchived = computed(() => this.project()?.status === 'archived');

  /**
   * Present when the viewing center rep's center has excluded this project.
   * Drives the exclusion banner. Null when the project is not excluded or
   * when the viewer is not a center rep / admin.
   */
  readonly exclusionInfo = computed(() => this.project()?.exclusion ?? null);

  /** True while an unexclude API call is in flight. */
  readonly unexcludeLoading = signal(false);

  readonly statusSeverity = computed<'success' | 'warn' | 'secondary'>(() => {
    const map: Record<string, 'success' | 'warn' | 'secondary'> = {
      active: 'success',
      draft: 'warn',
      archived: 'secondary',
    };
    return map[this.project()?.status ?? ''] ?? 'secondary';
  });

  readonly fundingLabel = computed(() => {
    const map: Record<string, string> = {
      window3: 'Window 3',
      bilateral: 'Bilateral',
      srv: 'SRV',
      other: 'Other',
    };
    return map[this.project()?.fundingSource ?? ''] ?? '';
  });

  /** Definition of the project's funding source, surfaced as a tooltip (empty if none defined). */
  readonly fundingDefinition = computed(() => {
    const map: Record<string, string> = {
      bilateral:
        'Funding that flows directly (not through the CGIAR Trust Fund) from a Funder to a Center in support of CGIAR Research.',
      window3: 'Funding that flows from the Trust Fund through Window 3 to a Center.',
      other: 'Funding provided by the Center from its own resources.',
    };
    return map[this.project()?.fundingSource ?? ''] ?? '';
  });

  /**
   * Sum of all budget line amounts for the footer row of the budget breakdown table.
   * Returns 0 when the project has no budgets.
   */
  readonly budgetTotal = computed(() =>
    /* MySQL decimal columns deserialize as strings through TypeORM, so we
     * coerce via Number() before summing — otherwise the reducer falls back
     * to string concatenation and breaks the CurrencyPipe downstream. */
    (this.project()?.budgets ?? []).reduce((sum, b) => sum + Number(b.amount ?? 0), 0),
  );

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  ngOnInit(): void {
    const raw = this.route.snapshot.paramMap.get('id');
    if (!raw) {
      this.router.navigate(['/projects']);
      return;
    }
    // Route params are always strings — coerce to integer before service calls.
    this.loadProject(Number(raw));
    this.loadSessionState();
  }

  /**
   * Reads the mapping-session kill switch once. Fails open on error: the
   * edit button stays and the backend (403 MAPPING_SESSION_CLOSED) decides.
   */
  private loadSessionState(): void {
    this.settingsService.getSettings().subscribe({
      next: (s) => this.sessionClosed.set(!!s.mappingSessionClosed),
      error: () => this.sessionClosed.set(false),
    });
  }

  // -----------------------------------------------------------------------
  // Data loading
  // -----------------------------------------------------------------------

  private loadProject(id: number): void {
    this.loading.set(true);
    this.error.set(false);

    this.projectsService.getProject(id).subscribe({
      next: (project) => {
        this.project.set(project);
        this.loading.set(false);
        // Load allocation and review data in the background after the project loads.
        this.loadReviewData(id);
      },
      error: () => {
        this.error.set(true);
        this.loading.set(false);
        this.messageService.add({
          severity: 'error',
          summary: 'Not Found',
          detail: 'Project could not be loaded.',
        });
      },
    });
  }

  /**
   * Loads the allocation summary and full review mappings for the given project.
   * Called after the project detail is successfully loaded.
   */
  private loadReviewData(projectId: number): void {
    this.loadingReview.set(true);

    // Fetch both in parallel; failures are silently swallowed so the
    // main project detail view remains usable even without review data.
    Promise.all([
      this.mappingsService
        .getAllocationSummary(projectId)
        .toPromise()
        .catch(() => null),
      this.mappingsService
        .getReviewSummary(projectId)
        .toPromise()
        .catch(() => null),
    ]).then(([summary, mappings]) => {
      if (summary) this.allocationSummary.set(summary);
      if (mappings) this.reviewMappings.set(mappings.filter((m) => m.status !== 'removed'));
      this.loadingReview.set(false);
    });
  }

  // -----------------------------------------------------------------------
  // Review summary helpers
  // -----------------------------------------------------------------------

  /**
   * Maps a mapping status to a PrimeNG Tag severity.
   */
  getMappingStatusSeverity(status: string): 'info' | 'success' | 'danger' {
    const map: Record<string, 'info' | 'success' | 'danger'> = {
      pending: 'info',
      approved: 'success',
      rejected: 'danger',
    };
    return map[status] ?? 'info';
  }

  /** high → success (green), medium → warn (amber), low → danger (red). */
  getRatingSeverity(
    r: 'high' | 'medium' | 'low' | null | undefined,
  ): 'success' | 'warn' | 'danger' | 'info' {
    if (r === 'high') return 'success';
    if (r === 'medium') return 'warn';
    if (r === 'low') return 'danger';
    return 'info';
  }

  // -----------------------------------------------------------------------
  // Export
  // -----------------------------------------------------------------------

  /** True while an Excel export request is in flight for this project. */
  readonly exportLoading = signal(false);

  /**
   * Downloads the current project as a multi-sheet Excel workbook.
   *
   * Shows a success toast when the download starts and error toasts for
   * 429 (throttled) or unexpected failures.
   */
  exportProject(): void {
    const project = this.project();
    if (!project || this.exportLoading()) return;

    this.exportLoading.set(true);

    this.exportService
      .exportProject(project.id)
      .pipe(
        // Safety net: always reset the loading flag regardless of how the
        // observable terminates (next+complete, error, or an unhandled throw).
        finalize(() => this.exportLoading.set(false)),
      )
      .subscribe({
        next: ({ filename }) => {
          this.messageService.add({
            severity: 'success',
            summary: 'Export started',
            detail: `Downloading ${filename}`,
            life: 4_000,
          });
        },
        error: (err: unknown) => {
          // The export service normalises all errors (blob bodies, network
          // failures, stream truncations) into a plain Error with a
          // human-readable message and an optional `.status` property.
          const status = (err as { status?: number })?.status;
          const message =
            err instanceof Error
              ? err.message
              : 'Could not generate the Excel file. Please try again.';

          if (status === 429) {
            this.messageService.add({
              severity: 'warn',
              summary: 'Please wait',
              detail: 'Too many export requests. Try again in a minute.',
              life: 6_000,
            });
          } else {
            this.messageService.add({
              severity: 'error',
              summary: 'Export failed',
              detail: message,
              life: 6_000,
            });
          }
        },
      });
  }

  // -----------------------------------------------------------------------
  // Navigation helpers
  // -----------------------------------------------------------------------

  /**
   * Removes the exclusion for the currently viewed project, clearing the
   * banner and restoring the project to the center rep's default view.
   *
   * Reloads the project after success so the banner disappears without
   * requiring a full page navigation.
   */
  unexclude(): void {
    const p = this.project();
    if (!p || this.unexcludeLoading()) return;

    this.unexcludeLoading.set(true);
    this.projectsService.unexcludeProject(p.id).subscribe({
      next: () => {
        this.unexcludeLoading.set(false);
        this.messageService.add({
          severity: 'success',
          summary: 'Project restored',
          detail: `"${p.name}" is visible in your center's project list again.`,
        });
        // Reload to clear the exclusion banner.
        this.loadProject(p.id);
      },
      error: () => {
        this.unexcludeLoading.set(false);
        this.messageService.add({
          severity: 'error',
          summary: 'Error',
          detail: 'Failed to restore the project. Please try again.',
        });
      },
    });
  }

  /**
   * Navigates back to the project list. When the user came from the list,
   * use `Location.back()` so the browser restores the exact filtered URL
   * (search, status, sort, page — all preserved via the list's query-param
   * sync). Otherwise (deep-link, fresh tab, arrived from elsewhere) fall
   * back to a plain navigation to the unfiltered list.
   */
  goBack(): void {
    if (this.cameFromProjectsList) {
      this.location.back();
    } else {
      this.router.navigate(['/projects']);
    }
  }
}
