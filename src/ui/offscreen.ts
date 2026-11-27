import { playWakeSound } from './wake-sound';

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'sound')
    return;
  playWakeSound();
});
