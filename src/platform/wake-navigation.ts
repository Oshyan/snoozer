// Observe only top-level requests on tabs currently being restored. A second
// navigation in the same tab starts a new chain, even on the same website.
import { eligibleUrl, matchesDestination } from '../core/model';

type Request = {
  marker: string;
  url: string;
  following: boolean;
  delivered: boolean;
};

export class WakeNavigations {
  private requests = new Map<number, Request>();
  constructor(private readonly changed: (id: number) => void) {}

  private before = (event: chrome.webNavigation.WebNavigationBaseCallbackDetails) => {
    const request = this.requests.get(event.tabId);
    if (request && event.frameId === 0 && !request.delivered)
      request.following = matchesDestination(event.url, request.url);
  };
  private commit = (event: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    const request = this.requests.get(event.tabId);
    if (!request || event.frameId !== 0 || request.delivered) return;
    const redirect = event.transitionQualifiers.some(
      (q) => q === 'server_redirect' || q === 'client_redirect',
    );
    request.delivered =
      matchesDestination(event.url, request.url) ||
      (request.following && redirect && eligibleUrl(event.url));
    request.following = false;
    if (!request.delivered) this.forget(event.tabId);
    this.changed(event.tabId);
  };

  // Reattach after a worker stop only if Chrome still shows the original
  // request pending on the saved marker. An unknown landing stays reviewable.
  watch(id: number, marker: string, url: string, following = false) {
    if (this.requests.get(id)?.marker === marker) return;
    if (!this.requests.size) {
      chrome.webNavigation.onBeforeNavigate.addListener(this.before);
      chrome.webNavigation.onCommitted.addListener(this.commit);
    }
    this.requests.set(id, { marker, url, following, delivered: false });
  }
  get(id: number, marker: string) {
    const request = this.requests.get(id);
    return request?.marker === marker ? request : undefined;
  }
  forget(id: number) {
    if (this.requests.delete(id) && !this.requests.size) {
      chrome.webNavigation.onBeforeNavigate.removeListener(this.before);
      chrome.webNavigation.onCommitted.removeListener(this.commit);
    }
  }
  retain(ids: Set<number>) {
    for (const id of this.requests.keys()) if (!ids.has(id)) this.forget(id);
  }
}
