/** The dashboard of each FoxNose API origin. Any other origin has no dashboard page to open. */
const DASHBOARDS: Record<string, string> = {
  'https://api.foxnose.net': 'https://app.foxnose.net',
  'https://staging.api.foxnose.net': 'https://staging.app.foxnose.net',
};

/** The dashboard page a browser is sent to after `foxnose login`, or undefined. */
export function signedInPageUrl(apiUrl: string): string | undefined {
  let origin: string;
  try {
    origin = new URL(apiUrl).origin;
  } catch {
    return undefined;
  }
  const dashboard = DASHBOARDS[origin];
  return dashboard ? `${dashboard}/cli/signed-in` : undefined;
}
