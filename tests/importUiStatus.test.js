import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('import UI terminal status', () => {
  it('shows failed jobs as interrupted and preserves their partial line count', () => {
    const page = readFileSync(new URL('../public/import.html', import.meta.url), 'utf8');
    const translations = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');

    expect(page).toContain('hasFailures: jobs.some(function (job) { return job.status === "failed"; })');
    expect(page).toContain('tr("import.interrupted_title", "Import interrompu")');
    expect(page).toContain('processed.toLocaleString() + (isActive ? " traitées…" : " traitées")');
    expect(translations).toContain("'import.interrupted_title': 'Import interrompu'");
    expect(translations).toContain("'import.interrupted_title': 'Import interrupted'");
  });

  it('treats completed_with_errors as terminal and shows its rejected-line details', () => {
    const page = readFileSync(new URL('../public/import.html', import.meta.url), 'utf8');
    const translations = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');

    expect(page).toContain('status === "completed_with_errors"');
    expect(page).toContain('job.rejectedLineCount');
    expect(page).toContain('tr("import.status.completed_with_errors", "Terminé avec des erreurs")');
    expect(translations).toContain("'import.status.completed_with_errors': 'Terminé avec des erreurs'");
    expect(translations).toContain("'import.status.completed_with_errors': 'Completed with errors'");
  });

  it('uses the platform palette for the import-history filters', () => {
    const page = readFileSync(new URL('../public/import.html', import.meta.url), 'utf8');
    const styles = readFileSync(new URL('../public/import.css', import.meta.url), 'utf8');

    expect(page).toContain('<div class="import-history-filters">');
    expect(styles).toContain('.import-history-filters input');
    expect(styles).toContain('background: var(--surface2)');
    expect(styles).toContain('color: var(--text)');
    expect(styles).toContain('border-color: var(--primary)');
  });

  it('opens import details with loading, visible errors, and scroll-to-panel behavior', () => {
    const page = readFileSync(new URL('../public/import.html', import.meta.url), 'utf8');

    expect(page).toContain('data-job-action="details"');
    expect(page).toContain('aria-controls="job-detail"');
    expect(page).toContain('function openJobDetails(jobId, button)');
    expect(page).toContain('api.get("/api/import/jobs/" + encodeURIComponent(jobId) + "/summary")');
    expect(page).toContain('content.textContent = tr("import.details_loading"');
    expect(page).toContain('panel.scrollIntoView({ behavior: "smooth", block: "nearest" })');
    expect(page).toContain('content.textContent = error && error.error');
  });
});
