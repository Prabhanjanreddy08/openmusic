package org.openmusic.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.wifi.WifiManager;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MusicService extends Service implements
        MediaPlayer.OnPreparedListener,
        MediaPlayer.OnCompletionListener,
        MediaPlayer.OnErrorListener,
        MediaPlayer.OnSeekCompleteListener,
        AudioManager.OnAudioFocusChangeListener {

    private static final String TAG = "OpenMusicService";
    public static final String CHANNEL_ID = "openmusic_playback_channel";
    public static final int NOTIFICATION_ID = 40401;

    public static final String ACTION_TOGGLE_PLAY = "org.openmusic.app.ACTION_TOGGLE";
    public static final String ACTION_NEXT = "org.openmusic.app.ACTION_NEXT";
    public static final String ACTION_PREV = "org.openmusic.app.ACTION_PREV";
    public static final String ACTION_STOP = "org.openmusic.app.ACTION_STOP";

    public interface MusicListener {
        void onPlaybackStateChanged(String state);
        void onTimeUpdated(long currentSeconds, long durationSeconds);
        void onTrackEnded();
        void onRemoteNext();
        void onRemotePrevious();
        void onRemoteSeek(long positionSeconds);
        void onPlaybackError(String message);
    }

    private final IBinder binder = new MusicBinder();
    private MediaPlayer mediaPlayer;
    private MediaSessionCompat mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private MusicListener listener;

    private String currentTrackId = "";
    private String currentTitle = "";
    private String currentArtist = "";
    private String currentAlbum = "";
    private String currentArtworkUrl = "";
    private String currentAudioUrl = "";
    private long currentDurationSec = 0;
    private Bitmap currentArtworkBitmap = null;

    private boolean isPrepared = false;
    private boolean isPlaying = false;
    private boolean resumeOnFocusGain = false;
    private float currentVolume = 1.0f;

    private final Handler progressHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            if (mediaPlayer != null && isPrepared && isPlaying) {
                try {
                    int posMs = mediaPlayer.getCurrentPosition();
                    int durMs = mediaPlayer.getDuration();
                    long posSec = posMs / 1000;
                    long durSec = durMs > 0 ? durMs / 1000 : currentDurationSec;
                    if (listener != null) {
                        listener.onTimeUpdated(posSec, durSec);
                    }
                    updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, posMs);
                } catch (Exception ignored) {}
                progressHandler.postDelayed(this, 500);
            }
        }
    };

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                pause();
            }
        }
    };

    public class MusicBinder extends Binder {
        public MusicService getService() {
            return MusicService.this;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        initMediaSession();

        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (powerManager != null) {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OpenMusic:WakeLock");
        }
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifi != null) {
            wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "OpenMusic:WifiLock");
        }

        try {
            IntentFilter filter = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(noisyReceiver, filter);
            }
        } catch (Exception e) {
            Log.w(TAG, "Error registering noisy receiver", e);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "OpenMusic Playback",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Background music playback controls and notifications");
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    private void initMediaSession() {
        mediaSession = new MediaSessionCompat(this, TAG);
        mediaSession.setFlags(
                MediaSessionCompat.FLAG_HANDLES_MEDIA_BUTTONS |
                MediaSessionCompat.FLAG_HANDLES_TRANSPORT_CONTROLS
        );

        mediaSession.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                resume();
            }

            @Override
            public void onPause() {
                pause();
            }

            @Override
            public void onSkipToNext() {
                if (listener != null) {
                    listener.onRemoteNext();
                }
            }

            @Override
            public void onSkipToPrevious() {
                if (listener != null) {
                    listener.onRemotePrevious();
                }
            }

            @Override
            public void onSeekTo(long pos) {
                seekTo(pos / 1000);
                if (listener != null) {
                    listener.onRemoteSeek(pos / 1000);
                }
            }

            @Override
            public void onStop() {
                stopPlayback();
            }
        });

        mediaSession.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            switch (intent.getAction()) {
                case ACTION_TOGGLE_PLAY:
                    if (isPlaying) pause(); else resume();
                    break;
                case ACTION_NEXT:
                    if (listener != null) listener.onRemoteNext();
                    break;
                case ACTION_PREV:
                    if (listener != null) listener.onRemotePrevious();
                    break;
                case ACTION_STOP:
                    stopPlayback();
                    stopSelf();
                    break;
            }
        }
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        // Keep foreground media service running if a track is playing or buffering when user swipes away the app
        if (!isPlaying && !isPrepared) {
            stopSelf();
        }
    }

    public void setMusicListener(MusicListener listener) {
        this.listener = listener;
    }

    public synchronized void play(String id, String title, String artist, String album, String audioUrl, String artworkUrl, long durationSec) {
        this.currentTrackId = id != null ? id : "";
        this.currentTitle = title != null ? title : "Unknown Title";
        this.currentArtist = artist != null ? artist : "Unknown Artist";
        this.currentAlbum = album != null ? album : "Open Music";
        this.currentAudioUrl = audioUrl != null ? audioUrl : "";
        this.currentArtworkUrl = artworkUrl != null ? artworkUrl : "";
        this.currentDurationSec = durationSec;
        this.currentArtworkBitmap = null;

        resetPlayer();
        requestAudioFocus();

        if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
        if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();

        try {
            mediaPlayer = new MediaPlayer();
            mediaPlayer.setAudioAttributes(new AudioAttributes.Builder()
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .build());

            mediaPlayer.setDataSource(currentAudioUrl);
            mediaPlayer.setOnPreparedListener(this);
            mediaPlayer.setOnCompletionListener(this);
            mediaPlayer.setOnErrorListener(this);
            mediaPlayer.setOnSeekCompleteListener(this);
            mediaPlayer.setVolume(currentVolume, currentVolume);

            if (listener != null) {
                listener.onPlaybackStateChanged("buffering");
            }
            updatePlaybackState(PlaybackStateCompat.STATE_BUFFERING, 0);
            startForeground(NOTIFICATION_ID, buildNotification());

            mediaPlayer.prepareAsync();
            loadArtworkAsync(currentArtworkUrl);
        } catch (Exception e) {
            Log.e(TAG, "Failed to start media player", e);
            if (listener != null) {
                listener.onPlaybackError("Failed to open audio: " + e.getMessage());
            }
        }
    }

    private void loadArtworkAsync(String urlString) {
        if (urlString == null || urlString.isEmpty()) return;
        artworkExecutor.execute(() -> {
            try {
                URL url = new URL(urlString);
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setDoInput(true);
                conn.connect();
                InputStream input = conn.getInputStream();
                Bitmap bitmap = BitmapFactory.decodeStream(input);
                if (bitmap != null) {
                    currentArtworkBitmap = bitmap;
                    new Handler(Looper.getMainLooper()).post(() -> {
                        updateMetadata();
                        updateNotification();
                    });
                }
            } catch (Exception e) {
                Log.w(TAG, "Failed to load artwork bitmap", e);
            }
        });
    }

    @Override
    public void onPrepared(MediaPlayer mp) {
        isPrepared = true;
        isPlaying = true;
        mp.start();

        int durMs = mp.getDuration();
        if (durMs > 0) currentDurationSec = durMs / 1000;

        updateMetadata();
        updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, 0);

        Notification notification = buildNotification();
        startForeground(NOTIFICATION_ID, notification);

        progressHandler.post(progressRunnable);

        if (listener != null) {
            listener.onPlaybackStateChanged("playing");
            listener.onTimeUpdated(0, currentDurationSec);
        }
    }

    public synchronized void pause() {
        if (mediaPlayer != null && isPlaying) {
            try {
                mediaPlayer.pause();
                isPlaying = false;
                progressHandler.removeCallbacks(progressRunnable);
                if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
                int pos = mediaPlayer.getCurrentPosition();
                updatePlaybackState(PlaybackStateCompat.STATE_PAUSED, pos);
                updateNotification();

                if (listener != null) {
                    listener.onPlaybackStateChanged("paused");
                }
            } catch (Exception ignored) {}
        }
    }

    public synchronized void resume() {
        if (mediaPlayer != null && isPrepared && !isPlaying) {
            requestAudioFocus();
            try {
                if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
                mediaPlayer.start();
                isPlaying = true;
                int pos = mediaPlayer.getCurrentPosition();
                updatePlaybackState(PlaybackStateCompat.STATE_PLAYING, pos);
                updateNotification();
                progressHandler.post(progressRunnable);

                if (listener != null) {
                    listener.onPlaybackStateChanged("playing");
                }
            } catch (Exception ignored) {}
        }
    }

    public synchronized void seekTo(long seconds) {
        if (mediaPlayer != null && isPrepared) {
            try {
                int msec = (int) (seconds * 1000);
                mediaPlayer.seekTo(msec);
                updatePlaybackState(isPlaying ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED, msec);
            } catch (Exception ignored) {}
        }
    }

    public synchronized void setVolume(float volume) {
        currentVolume = Math.max(0f, Math.min(1f, volume));
        if (mediaPlayer != null) {
            try {
                mediaPlayer.setVolume(currentVolume, currentVolume);
            } catch (Exception ignored) {}
        }
    }

    public synchronized void stopPlayback() {
        resetPlayer();
        stopForeground(true);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        abandonAudioFocus();
        if (listener != null) {
            listener.onPlaybackStateChanged("stopped");
        }
    }

    private void resetPlayer() {
        isPrepared = false;
        isPlaying = false;
        progressHandler.removeCallbacks(progressRunnable);
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.stop();
                mediaPlayer.reset();
                mediaPlayer.release();
            } catch (Exception ignored) {}
            mediaPlayer = null;
        }
        updatePlaybackState(PlaybackStateCompat.STATE_STOPPED, 0);
    }

    @Override
    public void onCompletion(MediaPlayer mp) {
        isPlaying = false;
        progressHandler.removeCallbacks(progressRunnable);
        updatePlaybackState(PlaybackStateCompat.STATE_PAUSED, 0);
        updateNotification();
        if (listener != null) {
            listener.onTrackEnded();
        }
    }

    @Override
    public boolean onError(MediaPlayer mp, int what, int extra) {
        Log.e(TAG, "MediaPlayer error: what=" + what + " extra=" + extra);
        resetPlayer();
        stopForeground(true);
        if (listener != null) {
            listener.onPlaybackError("Network playback error (" + what + ", " + extra + ")");
        }
        return true;
    }

    @Override
    public void onSeekComplete(MediaPlayer mp) {
        if (listener != null) {
            listener.onTimeUpdated(mp.getCurrentPosition() / 1000, currentDurationSec);
        }
    }

    private void updateMetadata() {
        MediaMetadataCompat.Builder builder = new MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_MEDIA_ID, currentTrackId)
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
                .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, currentAlbum)
                .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationSec * 1000);

        if (currentArtworkBitmap != null) {
            builder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, currentArtworkBitmap);
            builder.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, currentArtworkBitmap);
        }
        mediaSession.setMetadata(builder.build());
    }

    private void updatePlaybackState(int state, long positionMs) {
        long actions = PlaybackStateCompat.ACTION_PLAY |
                PlaybackStateCompat.ACTION_PAUSE |
                PlaybackStateCompat.ACTION_PLAY_PAUSE |
                PlaybackStateCompat.ACTION_SKIP_TO_NEXT |
                PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS |
                PlaybackStateCompat.ACTION_SEEK_TO |
                PlaybackStateCompat.ACTION_STOP;

        mediaSession.setPlaybackState(new PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(state, positionMs, 1.0f)
                .build());
    }

    private Notification buildNotification() {
        Intent openAppIntent = new Intent(this, MainActivity.class);
        openAppIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this, 0, openAppIntent,
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0
        );

        PendingIntent prevIntent = PendingIntent.getService(
                this, 1, new Intent(this, MusicService.class).setAction(ACTION_PREV),
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0
        );

        PendingIntent toggleIntent = PendingIntent.getService(
                this, 2, new Intent(this, MusicService.class).setAction(ACTION_TOGGLE_PLAY),
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0
        );

        PendingIntent nextIntent = PendingIntent.getService(
                this, 3, new Intent(this, MusicService.class).setAction(ACTION_NEXT),
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0
        );

        PendingIntent stopIntent = PendingIntent.getService(
                this, 4, new Intent(this, MusicService.class).setAction(ACTION_STOP),
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0
        );

        int playPauseIcon = isPlaying ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play;
        String playPauseTitle = isPlaying ? "Pause" : "Play";

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(currentTitle)
                .setContentText(currentArtist)
                .setSubText(currentAlbum)
                .setContentIntent(contentIntent)
                .setDeleteIntent(stopIntent)
                .setOngoing(isPlaying)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOnlyAlertOnce(true)
                .addAction(android.R.drawable.ic_media_previous, "Previous", prevIntent)
                .addAction(playPauseIcon, playPauseTitle, toggleIntent)
                .addAction(android.R.drawable.ic_media_next, "Next", nextIntent)
                .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                        .setMediaSession(mediaSession.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2));

        if (currentArtworkBitmap != null) {
            builder.setLargeIcon(currentArtworkBitmap);
        }

        return builder.build();
    }

    private void updateNotification() {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.notify(NOTIFICATION_ID, buildNotification());
        }
    }

    private void requestAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build())
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener(this, new Handler(Looper.getMainLooper()))
                    .build();
            audioManager.requestAudioFocus(audioFocusRequest);
        } else {
            audioManager.requestAudioFocus(this, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
            audioManager.abandonAudioFocusRequest(audioFocusRequest);
        } else {
            audioManager.abandonAudioFocus(this);
        }
    }

    @Override
    public void onAudioFocusChange(int focusChange) {
        switch (focusChange) {
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                // Incoming phone call! Pause and mark for auto-resume
                resumeOnFocusGain = isPlaying;
                pause();
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                // Navigation prompt, duck volume
                setVolume(0.25f);
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                setVolume(1.0f);
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false;
                    resume();
                }
                break;
            case AudioManager.AUDIOFOCUS_LOSS:
                // Another app started media
                resumeOnFocusGain = false;
                pause();
                break;
        }
    }

    public String getCurrentTrackId() { return currentTrackId; }
    public boolean isPlaying() { return isPlaying; }
    public long getCurrentDuration() { return currentDurationSec; }
    public long getCurrentPosition() {
        return (mediaPlayer != null && isPrepared) ? mediaPlayer.getCurrentPosition() / 1000 : 0;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        stopPlayback();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
        }
        try {
            unregisterReceiver(noisyReceiver);
        } catch (Exception ignored) {}
        artworkExecutor.shutdown();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }
}
