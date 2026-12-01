import Foundation
import Capacitor
import AVFoundation
import MediaPlayer

@objc(NativeAudioPlugin)
public class NativeAudioPlugin: CAPPlugin {
    
    private var player: AVPlayer?
    private var playerItem: AVPlayerItem?
    private var timeObserverToken: Any?
    private var statusObserver: NSKeyValueObservation?
    private var timeControlObserver: NSKeyValueObservation?
    
    private var currentTrackId: String = ""
    private var currentTitle: String = ""
    private var currentArtist: String = ""
    private var currentAlbum: String = ""
    private var currentArtworkUrl: String = ""
    private var currentDurationSec: Double = 0
    private var currentArtworkImage: UIImage?
    
    private var resumeOnInterruptionEnd = false
    private var isSeeking = false
    
    public override func load() {
        super.load()
        setupAudioSession()
        setupRemoteCommands()
        setupInterruptionNotifications()
    }
    
    private func setupAudioSession() {
        do {
            try AVAudioSession.sharedInstance().setCategory(
                .playback,
                mode: .default,
                options: [.allowBluetooth, .allowBluetoothA2DP, .allowAirPlay]
            )
            try AVAudioSession.sharedInstance().setActive(true)
        } catch {
            print("NativeAudioPlugin: Audio session error: \(error)")
        }
    }
    
    private func setupRemoteCommands() {
        let commandCenter = MPRemoteCommandCenter.shared()
        
        commandCenter.playCommand.isEnabled = true
        commandCenter.playCommand.addTarget { [weak self] _ in
            self?.resumePlayback()
            return .success
        }
        
        commandCenter.pauseCommand.isEnabled = true
        commandCenter.pauseCommand.addTarget { [weak self] _ in
            self?.pausePlayback()
            return .success
        }
        
        commandCenter.togglePlayPauseCommand.isEnabled = true
        commandCenter.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            if self.player?.timeControlStatus == .playing {
                self.pausePlayback()
            } else {
                self.resumePlayback()
            }
            return .success
        }
        
        commandCenter.nextTrackCommand.isEnabled = true
        commandCenter.nextTrackCommand.addTarget { [weak self] _ in
            self?.notifyListeners("remoteNext", data: [:])
            return .success
        }
        
        commandCenter.previousTrackCommand.isEnabled = true
        commandCenter.previousTrackCommand.addTarget { [weak self] _ in
            self?.notifyListeners("remotePrevious", data: [:])
            return .success
        }
        
        commandCenter.changePlaybackPositionCommand.isEnabled = true
        commandCenter.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self = self, let positionEvent = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            let position = positionEvent.positionTime
            self.seekTo(seconds: position)
            self.notifyListeners("remoteSeek", data: ["position": position])
            return .success
        }
    }
    
    private func setupInterruptionNotifications() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioSessionInterruption),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
        
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioRouteChange),
            name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance()
        )
    }
    
    @objc private func handleAudioSessionInterruption(notification: Notification) {
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else {
            return
        }
        
        switch type {
        case .began:
            // Incoming phone call, Siri, alarm!
            resumeOnInterruptionEnd = (player?.timeControlStatus == .playing)
            player?.pause()
            notifyListeners("playbackStateChanged", data: ["state": "paused"])
        case .ended:
            guard let optionsValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt else { return }
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsValue)
            if options.contains(.shouldResume) && resumeOnInterruptionEnd {
                resumeOnInterruptionEnd = false
                try? AVAudioSession.sharedInstance().setActive(true)
                player?.play()
                notifyListeners("playbackStateChanged", data: ["state": "playing"])
            }
        @unknown default:
            break
        }
    }
    
    @objc private func handleAudioRouteChange(notification: Notification) {
        guard let userInfo = notification.userInfo,
              let reasonValue = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue) else {
            return
        }
        
        // When headphones/AirPods disconnected, pause playback
        if reason == .oldDeviceUnavailable {
            pausePlayback()
        }
    }
    
    @objc func play(_ call: CAPPluginCall) {
        let id = call.getString("id") ?? ""
        let title = call.getString("title") ?? "Unknown Title"
        let artist = call.getString("artist") ?? "Unknown Artist"
        let album = call.getString("album") ?? "Open Music"
        guard let audioUrlString = call.getString("audioUrl"), let url = URL(string: audioUrlString) else {
            call.reject("Valid audioUrl is required")
            return
        }
        let artworkUrl = call.getString("artworkUrl") ?? ""
        let duration = call.getDouble("duration") ?? 0
        
        self.currentTrackId = id
        self.currentTitle = title
        self.currentArtist = artist
        self.currentAlbum = album
        self.currentArtworkUrl = artworkUrl
        self.currentDurationSec = duration
        self.currentArtworkImage = nil
        
        // Reset previous player & observers to ensure NO duplicate audio
        cleanupPlayer()
        setupAudioSession()
        
        let asset = AVURLAsset(url: url)
        let item = AVPlayerItem(asset: asset)
        self.playerItem = item
        
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(playerItemDidReachEnd),
            name: .AVPlayerItemDidPlayToEndTime,
            object: item
        )
        
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(playerItemFailedToPlayToEndTime(_:)),
            name: .AVPlayerItemFailedToPlayToEndTimeErrorKey as NSNotification.Name,
            object: item
        )
        
        let newPlayer = AVPlayer(playerItem: item)
        newPlayer.automaticallyWaitsToMinimizeStalling = true
        self.player = newPlayer
        
        // Time observer
        let interval = CMTime(seconds: 0.5, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
        timeObserverToken = newPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            guard let self = self, !self.isSeeking else { return }
            let curSec = time.seconds
            let durSec = self.playerItem?.duration.seconds ?? self.currentDurationSec
            let validDur = durSec.isFinite && durSec > 0 ? durSec : self.currentDurationSec
            self.notifyListeners("timeUpdated", data: [
                "currentTime": curSec,
                "duration": validDur
            ])
            self.updateNowPlayingPosition(currentTime: curSec, duration: validDur)
        }
        
        // Status observer
        statusObserver = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            guard let self = self else { return }
            DispatchQueue.main.async {
                if item.status == .readyToPlay {
                    self.player?.play()
                    self.notifyListeners("playbackStateChanged", data: ["state": "playing"])
                    let d = item.duration.seconds
                    if d.isFinite && d > 0 { self.currentDurationSec = d }
                    self.updateNowPlayingInfo()
                } else if item.status == .failed {
                    let err = item.error?.localizedDescription ?? "Playback failed"
                    self.notifyListeners("playbackError", data: ["message": err])
                }
            }
        }
        
        timeControlObserver = newPlayer.observe(\.timeControlStatus, options: [.new]) { [weak self] p, _ in
            guard let self = self else { return }
            DispatchQueue.main.async {
                switch p.timeControlStatus {
                case .playing:
                    self.notifyListeners("playbackStateChanged", data: ["state": "playing"])
                    self.updateNowPlayingPlaybackRate(1.0)
                case .paused:
                    self.notifyListeners("playbackStateChanged", data: ["state": "paused"])
                    self.updateNowPlayingPlaybackRate(0.0)
                case .waitingToPlayAtSpecifiedRate:
                    self.notifyListeners("playbackStateChanged", data: ["state": "buffering"])
                @unknown default:
                    break
                }
            }
        }
        
        notifyListeners("playbackStateChanged", data: ["state": "buffering"])
        updateNowPlayingInfo()
        loadArtworkImage(urlString: artworkUrl)
        
        call.resolve(["success": true])
    }
    
    private func loadArtworkImage(urlString: String) {
        guard let url = URL(string: urlString) else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self = self, let data = data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                self.currentArtworkImage = image
                self.updateNowPlayingInfo()
            }
        }.resume()
    }
    
    private func updateNowPlayingInfo() {
        var info = [String: Any]()
        info[MPMediaItemPropertyTitle] = currentTitle
        info[MPMediaItemPropertyArtist] = currentArtist
        info[MPMediaItemPropertyAlbumTitle] = currentAlbum
        info[MPMediaItemPropertyPlaybackDuration] = currentDurationSec
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player?.currentTime().seconds ?? 0
        info[MPNowPlayingInfoPropertyPlaybackRate] = (player?.timeControlStatus == .playing) ? 1.0 : 0.0
        
        if let image = currentArtworkImage {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        }
        
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
    
    private func updateNowPlayingPosition(currentTime: Double, duration: Double) {
        guard var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = currentTime
        info[MPMediaItemPropertyPlaybackDuration] = duration
        info[MPNowPlayingInfoPropertyPlaybackRate] = (player?.timeControlStatus == .playing) ? 1.0 : 0.0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
    
    private func updateNowPlayingPlaybackRate(_ rate: Float) {
        guard var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
        info[MPNowPlayingInfoPropertyPlaybackRate] = rate
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player?.currentTime().seconds ?? 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }
    
    @objc func pause(_ call: CAPPluginCall) {
        pausePlayback()
        call.resolve()
    }
    
    @objc func resume(_ call: CAPPluginCall) {
        resumePlayback()
        call.resolve()
    }
    
    private func pausePlayback() {
        player?.pause()
        notifyListeners("playbackStateChanged", data: ["state": "paused"])
        updateNowPlayingPlaybackRate(0.0)
    }
    
    private func resumePlayback() {
        try? AVAudioSession.sharedInstance().setActive(true)
        player?.play()
        notifyListeners("playbackStateChanged", data: ["state": "playing"])
        updateNowPlayingPlaybackRate(1.0)
    }
    
    @objc func seek(_ call: CAPPluginCall) {
        let position = call.getDouble("position") ?? 0
        seekTo(seconds: position)
        call.resolve()
    }
    
    private func seekTo(seconds: Double) {
        guard let p = player else { return }
        isSeeking = true
        let cmTime = CMTime(seconds: seconds, preferredTimescale: CMTimeScale(NSEC_PER_SEC))
        p.seek(to: cmTime, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            self?.isSeeking = false
            self?.updateNowPlayingPosition(currentTime: seconds, duration: self?.currentDurationSec ?? 0)
        }
    }
    
    @objc func setVolume(_ call: CAPPluginCall) {
        let vol = call.getFloat("volume") ?? 1.0
        player?.volume = max(0, min(1, vol))
        call.resolve()
    }
    
    @objc func stop(_ call: CAPPluginCall) {
        cleanupPlayer()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        notifyListeners("playbackStateChanged", data: ["state": "stopped"])
        call.resolve()
    }
    
    @objc func getState(_ call: CAPPluginCall) {
        let isPlaying = player?.timeControlStatus == .playing
        let cur = player?.currentTime().seconds ?? 0
        let dur = currentDurationSec
        call.resolve([
            "trackId": currentTrackId,
            "playing": isPlaying,
            "currentTime": cur.isFinite ? cur : 0,
            "duration": dur.isFinite ? dur : 0
        ])
    }
    
    @objc private func playerItemDidReachEnd() {
        notifyListeners("trackEnded", data: [:])
    }
    
    @objc private func playerItemFailedToPlayToEndTime(_ notification: Notification) {
        let err = (notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error)?.localizedDescription ?? "Playback error"
        notifyListeners("playbackError", data: ["message": err])
    }
    
    private func cleanupPlayer() {
        if let token = timeObserverToken {
            player?.removeTimeObserver(token)
            timeObserverToken = nil
        }
        statusObserver?.invalidate()
        statusObserver = nil
        timeControlObserver?.invalidate()
        timeControlObserver = nil
        
        NotificationCenter.default.removeObserver(self, name: .AVPlayerItemDidPlayToEndTime, object: playerItem)
        NotificationCenter.default.removeObserver(self, name: .AVPlayerItemFailedToPlayToEndTimeErrorKey as NSNotification.Name, object: playerItem)
        
        player?.pause()
        player = nil
        playerItem = nil
    }
    
    deinit {
        cleanupPlayer()
        NotificationCenter.default.removeObserver(self)
    }
}
