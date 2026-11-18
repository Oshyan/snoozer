let playing = false;
chrome.runtime.onMessage.addListener((message: unknown) => {
  if (
    !message ||
    typeof message !== 'object' ||
    !('type' in message) ||
    message.type !== 'sound' ||
    playing
  )
    return;
  playing = true;
  const audio = new AudioContext();
  const gain = audio.createGain();
  const oscillator = audio.createOscillator();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(660, audio.currentTime);
  oscillator.frequency.setValueAtTime(880, audio.currentTime + 0.12);
  gain.gain.setValueAtTime(0, audio.currentTime);
  gain.gain.linearRampToValueAtTime(0.09, audio.currentTime + 0.025);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.32);
  oscillator.connect(gain).connect(audio.destination);
  oscillator.start();
  oscillator.stop(audio.currentTime + 0.35);
  oscillator.onended = () => {
    void audio.close();
    playing = false;
  };
});
