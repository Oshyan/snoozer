// Observe only the top-level requests owned by an unfinished wake.
import { eligibleUrl, matchesDestination } from '../core/model';

type Request = { marker: string; url: string; following: boolean; delivered: boolean };
const prefix = 'wake-navigation:';

export class WakeNavigations {
  private requests = new Map<number, Request>();
  readonly ready: Promise<void>;

  constructor(private readonly changed: (id: number) => void) {
    // The next navigation event can itself wake this worker. Subscribe before
    // the asynchronous read, then process the event using its session receipt.
    this.listen();
    this.ready = this.restore();
  }
  private async restore() {
    const keys = (await chrome.storage.session.getKeys()).filter((key) => key.startsWith(prefix));
    if (keys.length) {
      const saved = await chrome.storage.session.get<Record<string, Request>>(keys);
      for (const [key, request] of Object.entries(saved))
        this.requests.set(Number(key.slice(prefix.length)), request);
    }
    this.stopIfIdle();
  }
  private listen() {
    chrome.webNavigation.onBeforeNavigate.addListener(this.before);
    chrome.webNavigation.onCommitted.addListener(this.commit);
  }
  private stopIfIdle() {
    if (this.requests.size) return;
    chrome.webNavigation.onBeforeNavigate.removeListener(this.before);
    chrome.webNavigation.onCommitted.removeListener(this.commit);
  }
  private save(id: number, request: Request) {
    this.requests.set(id, request);
    return chrome.storage.session.set({ [prefix + id]: request });
  }
  private before = async (event: chrome.webNavigation.WebNavigationBaseCallbackDetails) => {
    if (event.frameId !== 0) return;
    await this.ready;
    const request = this.requests.get(event.tabId);
    if (!request || request.delivered) return;
    const following = matchesDestination(event.url, request.url);
    if (following !== request.following) await this.save(event.tabId, { ...request, following });
  };
  private commit = async (event: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (event.frameId !== 0) return;
    await this.ready;
    const request = this.requests.get(event.tabId);
    if (!request || request.delivered) return;
    const redirect = event.transitionQualifiers.some(
      (q) => q === 'server_redirect' || q === 'client_redirect',
    );
    if (
      matchesDestination(event.url, request.url) ||
      (request.following && redirect && eligibleUrl(event.url))
    )
      await this.save(event.tabId, { ...request, following: false, delivered: true });
    else await this.forget(event.tabId);
    this.changed(event.tabId);
  };
  async watch(id: number, marker: string, url: string, following = false) {
    await this.ready;
    if (this.requests.get(id)?.marker === marker) return;
    if (!this.requests.size) this.listen();
    const request = { marker, url, following, delivered: false };
    try {
      await this.save(id, request);
    } catch (error) {
      // The navigation has not been issued. A retry must register a fresh receipt.
      if (this.requests.get(id) === request) {
        this.requests.delete(id);
        this.stopIfIdle();
      }
      throw error;
    }
  }
  get(id: number, marker: string) {
    const request = this.requests.get(id);
    return request?.marker === marker ? request : undefined;
  }
  async forget(id: number) {
    await this.ready;
    if (!this.requests.delete(id)) return;
    this.stopIfIdle();
    await chrome.storage.session.remove(prefix + id);
  }
  async retain(ids: Set<number>) {
    await this.ready;
    await Promise.all(
      [...this.requests.keys()].filter((id) => !ids.has(id)).map((id) => this.forget(id)),
    );
  }
}
