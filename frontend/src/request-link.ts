/** The link from the "files ready" mail: <path>?request=<R-…>&get=downloader. */
export interface RequestLink {
  requestId: string;
  get: 'downloader';
}

/** Reads a request link from the query string and removes its parameters from the address
 * bar. Call only once logged in: before that the link must stay in the URL, so the login
 * code mail's return link (built from the current URL) brings the user back to it. */
export function consumeRequestLink(): RequestLink | null {
  const params = new URLSearchParams(window.location.search);
  const requestId = params.get('request');
  const get = params.get('get');
  if (!requestId) return null;
  params.delete('request');
  params.delete('get');
  const query = params.toString();
  history.replaceState(history.state, '', window.location.pathname + (query ? `?${query}` : '') + window.location.hash);
  return get === 'downloader' ? { requestId, get } : null;
}
