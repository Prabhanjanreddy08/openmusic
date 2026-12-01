import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { Track } from './source';

export interface NativeAudioPluginInterface {
  play(options: {
    id: string;
    title: string;
    artist: string;
    album: string;
    audioUrl: string;
    artworkUrl: string;
    duration: number;
  }): Promise<{ success: boolean }>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(options: { position: number }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  stop(): Promise<void>;
  getState(): Promise<{
    trackId: string;
    playing: boolean;
    currentTime: number;
    duration: number;
  }>;
  addListener(
    eventName: 'playbackStateChanged',
    listenerFunc: (data: { state: 'playing' | 'paused' | 'stopped' | 'buffering' }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'timeUpdated',
    listenerFunc: (data: { currentTime: number; duration: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'trackEnded',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'remoteNext',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'remotePrevious',
    listenerFunc: () => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'remoteSeek',
    listenerFunc: (data: { position: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'playbackError',
    listenerFunc: (data: { message: string }) => void
  ): Promise<PluginListenerHandle>;
}

// Register the native plugin; returns proxy on native, undefined/no-op on web
export const NativeAudio = registerPlugin<NativeAudioPluginInterface>('NativeAudio');

export function isNativePlatform(): boolean {
  return Capacitor.isNativePlatform();
}

export async function playNativeTrack(track: Track): Promise<boolean> {
  if (!isNativePlatform()) return false;
  try {
    const res = await NativeAudio.play({
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album || 'Open Music',
      audioUrl: track.audioUrl,
      artworkUrl: track.artworkUrl || '',
      duration: track.duration || 0,
    });
    return Boolean(res?.success);
  } catch (err) {
    console.warn('NativeAudio.play failed, will fallback to web audio:', err);
    return false;
  }
}

export async function pauseNativeTrack(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await NativeAudio.pause();
  } catch (err) {
    console.warn('NativeAudio.pause error:', err);
  }
}

export async function resumeNativeTrack(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await NativeAudio.resume();
  } catch (err) {
    console.warn('NativeAudio.resume error:', err);
  }
}

export async function seekNativeTrack(seconds: number): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await NativeAudio.seek({ position: Math.max(0, Math.floor(seconds)) });
  } catch (err) {
    console.warn('NativeAudio.seek error:', err);
  }
}

export async function setNativeVolume(volume: number): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await NativeAudio.setVolume({ volume: Math.max(0, Math.min(1, volume)) });
  } catch (err) {
    console.warn('NativeAudio.setVolume error:', err);
  }
}

export async function stopNativeTrack(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await NativeAudio.stop();
  } catch (err) {
    console.warn('NativeAudio.stop error:', err);
  }
}
