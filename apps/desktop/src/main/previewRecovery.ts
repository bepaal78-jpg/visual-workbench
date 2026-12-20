export interface BlankPageProbe {
  isLocalUrl: boolean;
  isLoading: boolean;
  devStatus: string;
  readyState: string;
  textLength: number;
  hasMediaOrControls: boolean;
  innerHtmlLength: number;
  blankRetries: number;
}

/** Delay after did-finish-load before checking whether a local page is dead-blank. */
export const BLANK_CHECK_DELAY_MS = 3500;

/** Max automatic blank-page recoveries per URL (never loop). */
export const MAX_BLANK_RETRIES = 1;

export function isLocalPreviewUrl(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url);
}

/** True for frameworks that patch edits live via HMR/Fast Refresh. */
export function frameworkHasHmr(framework: string | undefined): boolean {
  return framework !== 'web-generic' && framework !== 'unknown' && framework !== 'native-windows';
}

/** Only force-reload after a completed AI edit when the framework has no HMR. */
export function shouldForceReloadAfterEdit(
  framework: string | undefined,
  status: string,
  foundInDom: boolean,
): boolean {
  return !frameworkHasHmr(framework) && status === 'completed' && !foundInDom;
}

/** Conservative check: recover at most once, only for a finished, truly empty local page. */
export function shouldRecoverBlankPage(probe: BlankPageProbe): boolean {
  if (!probe.isLocalUrl || probe.isLoading) return false;
  if (probe.devStatus !== 'running') return false;
  if (probe.readyState !== 'complete') return false;
  if (probe.blankRetries >= MAX_BLANK_RETRIES) return false;
  if (probe.textLength > 0 || probe.hasMediaOrControls) return false;
  return probe.innerHtmlLength < 120;
}

/** Fast retry backoff so desktop & mobile appear as soon as the dev server starts answering. */
export function failLoadRetryDelayMs(attempt: number): number {
  if (attempt <= 0) return 250;
  if (attempt === 1) return 450;
  if (attempt === 2) return 750;
  return Math.min(5000, 900 + (attempt - 2) * 400);
}
