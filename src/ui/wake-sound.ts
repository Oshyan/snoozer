export function playWakeSound(onEnd?: () => void): () => void {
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
  const finish = () => {
    oscillator.onended = null;
    void audio.close();
    onEnd?.();
  };
  oscillator.onended = finish;
  return finish;
}
