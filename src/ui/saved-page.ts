import { eligibleUrl, isFileUrl } from '../core/model';
import { openPageTab } from '../platform/page-access';

// Native links can also open from Chrome's context menu. Only expose an href for
// web pages. A local page must pass the permission check on every activation.
export function savedPage(
  url: string,
  title: string,
  newTab: boolean,
  showError: (message: string) => void,
): HTMLElement {
  if (!eligibleUrl(url)) {
    const text = document.createElement('span');
    text.textContent = title;
    return text;
  }
  if (!isFileUrl(url)) {
    const link = document.createElement('a');
    link.textContent = title;
    link.href = url;
    if (newTab) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    return link;
  }
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'saved-page quiet';
  open.textContent = title;
  const activate = async (event: MouseEvent) => {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault();
    const background = event.button === 1 || event.ctrlKey || event.metaKey;
    try {
      await openPageTab({ url, active: !background });
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  };
  open.addEventListener('click', activate);
  open.addEventListener('auxclick', activate);
  return open;
}
