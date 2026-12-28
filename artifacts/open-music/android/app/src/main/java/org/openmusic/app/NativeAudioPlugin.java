package org.openmusic.app;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.IBinder;
import android.util.Log;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "NativeAudio")
public class NativeAudioPlugin extends Plugin implements MusicService.MusicListener {

    private static final String TAG = "NativeAudioPlugin";
    private MusicService musicService;
    private boolean isBound = false;

    private String pendingPlayId;
    private String pendingTitle;
    private String pendingArtist;
    private String pendingAlbum;
    private String pendingAudioUrl;
    private String pendingArtworkUrl;
    private long pendingDuration;

    private final ServiceConnection serviceConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            MusicService.MusicBinder musicBinder = (MusicService.MusicBinder) binder;
            musicService = musicBinder.getService();
            musicService.setMusicListener(NativeAudioPlugin.this);
            isBound = true;

            if (pendingAudioUrl != null) {
                musicService.play(
                        pendingPlayId,
                        pendingTitle,
                        pendingArtist,
                        pendingAlbum,
                        pendingAudioUrl,
                        pendingArtworkUrl,
                        pendingDuration
                );
                pendingAudioUrl = null;
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            musicService = null;
            isBound = false;
        }
    };

    @Override
    public void load() {
        super.load();
        bindMusicService();
    }

    private void bindMusicService() {
        Context context = getContext();
        if (context != null && !isBound) {
            Intent intent = new Intent(context, MusicService.class);
            try {
                ContextCompat.startForegroundService(context, intent);
                context.bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE);
            } catch (Exception e) {
                Log.e(TAG, "Failed to start/bind MusicService", e);
            }
        }
    }

    @PluginMethod
    public void play(PluginCall call) {
        String id = call.getString("id", "");
        String title = call.getString("title", "Unknown Title");
        String artist = call.getString("artist", "Unknown Artist");
        String album = call.getString("album", "Open Music");
        String audioUrl = call.getString("audioUrl", "");
        String artworkUrl = call.getString("artworkUrl", "");
        long duration = call.getInt("duration", 0);

        if (audioUrl == null || audioUrl.isEmpty()) {
            call.reject("audioUrl is required");
            return;
        }

        Context context = getContext();
        if (context != null) {
            try {
                ContextCompat.startForegroundService(context, new Intent(context, MusicService.class));
            } catch (Exception e) {
                Log.w(TAG, "Failed to promote MusicService to foreground", e);
            }
        }
        bindMusicService();

        if (musicService != null && isBound) {
            musicService.play(id, title, artist, album, audioUrl, artworkUrl, duration);
        } else {
            pendingPlayId = id;
            pendingTitle = title;
            pendingArtist = artist;
            pendingAlbum = album;
            pendingAudioUrl = audioUrl;
            pendingArtworkUrl = artworkUrl;
            pendingDuration = duration;
        }

        JSObject ret = new JSObject();
        ret.put("success", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void pause(PluginCall call) {
        if (musicService != null) {
            musicService.pause();
        }
        call.resolve();
    }

    @PluginMethod
    public void resume(PluginCall call) {
        if (musicService != null) {
            musicService.resume();
        }
        call.resolve();
    }

    @PluginMethod
    public void seek(PluginCall call) {
        long position = call.getInt("position", 0);
        if (musicService != null) {
            musicService.seekTo(position);
        }
        call.resolve();
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        Double volume = call.getDouble("volume", 1.0);
        if (musicService != null) {
            musicService.setVolume(volume.floatValue());
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (musicService != null) {
            musicService.stopPlayback();
        }
        call.resolve();
    }

    @PluginMethod
    public void getState(PluginCall call) {
        JSObject ret = new JSObject();
        if (musicService != null) {
            ret.put("trackId", musicService.getCurrentTrackId());
            ret.put("playing", musicService.isPlaying());
            ret.put("currentTime", musicService.getCurrentPosition());
            ret.put("duration", musicService.getCurrentDuration());
        } else {
            ret.put("trackId", "");
            ret.put("playing", false);
            ret.put("currentTime", 0);
            ret.put("duration", 0);
        }
        call.resolve(ret);
    }

    // MusicListener callbacks
    @Override
    public void onPlaybackStateChanged(String state) {
        JSObject data = new JSObject();
        data.put("state", state);
        notifyListeners("playbackStateChanged", data);
    }

    @Override
    public void onTimeUpdated(long currentSeconds, long durationSeconds) {
        JSObject data = new JSObject();
        data.put("currentTime", currentSeconds);
        data.put("duration", durationSeconds);
        notifyListeners("timeUpdated", data);
    }

    @Override
    public void onTrackEnded() {
        notifyListeners("trackEnded", new JSObject());
    }

    @Override
    public void onRemoteNext() {
        notifyListeners("remoteNext", new JSObject());
    }

    @Override
    public void onRemotePrevious() {
        notifyListeners("remotePrevious", new JSObject());
    }

    @Override
    public void onRemoteSeek(long positionSeconds) {
        JSObject data = new JSObject();
        data.put("position", positionSeconds);
        notifyListeners("remoteSeek", data);
    }

    @Override
    public void onPlaybackError(String message) {
        JSObject data = new JSObject();
        data.put("message", message);
        notifyListeners("playbackError", data);
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        Context context = getContext();
        if (context != null && isBound) {
            try {
                context.unbindService(serviceConnection);
            } catch (Exception ignored) {}
            isBound = false;
        }
    }
}
