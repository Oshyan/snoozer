import { sendCommand } from '../platform/command-port';
import { savedPage } from './saved-page';
import { eligibleUrl, type Response } from '../core/model';

// Older Chrome history entries still point here. Read their occurrence from
// Snoozer's journal without starting a new wake or changing a saved schedule.
async function showRecord() {
  const detail = document.querySelector('main p')!;
  const hash = location.hash;
  const heading = document.querySelector('h1')!;
  const list = document.querySelector('ul')!;
  list.hidden = true;
  list.replaceChildren();
  heading.textContent = 'Restoration record';
  try {
    const token = decodeURIComponent(hash.slice(1));
    const separator = token.indexOf(':');
    const occurrence = token.slice(0, separator);
    const member = token.slice(separator + 1);
    const result: Response = await sendCommand({ type: 'state' });
    if (hash !== location.hash) return;
    if (!result.ok || !result.state) throw new Error();
    if (result.state.jobs.some((job) => job.occurrence?.id === occurrence)) {
      detail.textContent = 'This wake is still in progress. Open Recovery to see its status.';
      return;
    }
    const entry = result.state.history.find(
      (item) => item.action === 'woke' && item.id === occurrence,
    );
    const members = entry?.job.members.filter(
      (item) => (member === 'anchor' || item.id === member) && eligibleUrl(item.url),
    );
    if (separator < 1 || !members?.length) {
      detail.textContent = 'Snoozer no longer has a matching wake in its saved history.';
      return;
    }
    heading.textContent = members.length === 1 ? 'Restored tab' : 'Restored window';
    detail.textContent =
      members.length === 1 ? 'Open the page from this wake.' : 'Choose a page from this wake.';
    for (const item of members) {
      const link = savedPage(item.url, item.title || item.url, false, (message) => {
        detail.textContent = message;
      });
      link.title = item.url;
      const row = document.createElement('li');
      row.append(link);
      list.append(row);
    }
    list.hidden = false;
  } catch {
    detail.textContent = 'Snoozer could not look up this wake. Open Recovery to check its status.';
  }
}
window.addEventListener('hashchange', showRecord);
void showRecord();
