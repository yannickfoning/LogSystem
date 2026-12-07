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
});
