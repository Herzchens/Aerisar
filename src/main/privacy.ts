// Enhanced/Strict privacy cancels only Discord's analytics and metrics upload endpoints.
// Electron allows one onBeforeRequest listener per session and the desktop core uses it,
// so the core's later registration is composed with ours rather than replacing it.
import type { BeforeRequestFilter, BeforeRequestListener, WebRequestLike } from './electron-api.ts';

const OWN_PATTERNS = ['discord.com', 'ptb.discord.com', 'canary.discord.com'].flatMap((host) => [
  `https://${host}/api/*/science`,
  `https://${host}/api/*/metrics*`,
]);

const BLOCKED_PATH = /^\/api\/v\d+\/(?:science|metrics(?:\/v\d+)?)$/;

export function isBlockedTelemetryUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      /^(?:(?:ptb|canary)\.)?discord\.com$/.test(parsed.hostname) &&
      BLOCKED_PATH.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

function matches(url: string, filter: BeforeRequestFilter | null): boolean {
  const patterns = filter?.urls;
  if (patterns === undefined || patterns.length === 0) {
    return true;
  }
  return patterns.some((pattern) => {
    if (pattern === '<all_urls>') {
      return true;
    }
    const body = pattern
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    return new RegExp(`^${body}$`).test(url);
  });
}

export function installTelemetryFilter(webRequest: WebRequestLike): void {
  const register = webRequest.onBeforeRequest.bind(webRequest);
  let theirs: { filter: BeforeRequestFilter | null; listener: BeforeRequestListener } | null = null;

  const combined: BeforeRequestListener = (details, callback) => {
    if (isBlockedTelemetryUrl(details.url)) {
      callback({ cancel: true });
    } else if (theirs !== null && matches(details.url, theirs.filter)) {
      theirs.listener(details, callback);
    } else {
      callback({});
    }
  };

  const refresh = (): void => {
    let others: readonly string[] = [];
    if (theirs !== null) {
      // An unfiltered foreign listener needs every URL.
      others = theirs.filter?.urls?.length ? theirs.filter.urls : ['<all_urls>'];
    }
    register({ urls: [...new Set([...OWN_PATTERNS, ...others])] }, combined);
  };

  webRequest.onBeforeRequest = (filter, listener) => {
    if (typeof filter === 'function') {
      theirs = { filter: null, listener: filter };
    } else if (typeof listener === 'function') {
      theirs = { filter, listener };
    } else {
      theirs = null;
    }
    refresh();
  };
  refresh();
}
