package xyz.enoki.kinomi;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;

/**
 * Kinomi アラームプラグイン。
 *
 * 作業完了・承認要求を、寝ていても気づける大きい音で知らせる。
 * STREAM_ALARM の音量を最大化し（元の音量は保存して終了時に復元）、
 * アラーム音（USAGE_ALARM）をループ再生しながら振動する。
 * アラームストリームはマナーモード（サイレント/バイブ）でも鳴るのが
 * Android の仕様。ただし「おやすみモード（Do Not Disturb）」の設定で
 * アラームが許可されていない場合や、アプリのプロセスが殺されている場合は
 * 鳴らない。詳細と限界は android/README.md を参照。
 *
 * JS 側: Capacitor.Plugins.KinomiAlarm.ring({ seconds }) / .stop()
 */
@CapacitorPlugin(name = "KinomiAlarm")
public class KinomiAlarmPlugin extends Plugin {

    private static final int DEFAULT_SECONDS = 15;
    private static final int MAX_SECONDS = 300;
    private static final long[] VIBRATION_PATTERN = {0, 500, 250, 500, 250};

    private final Handler handler = new Handler(Looper.getMainLooper());
    private MediaPlayer player;
    private Vibrator vibrator;
    private Runnable autoStop;
    private int savedAlarmVolume = -1;

    @PluginMethod
    public void ring(PluginCall call) {
        int seconds = clampSeconds(call.getInt("seconds", DEFAULT_SECONDS));
        Context context = getContext();
        AudioManager audio = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audio == null) {
            call.reject("AudioManager を取得できませんでした");
            return;
        }

        stopInternal(false);

        // アラーム音量を最大化（元に戻せるよう保存）。
        savedAlarmVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM);
        int maxVolume = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM);
        audio.setStreamVolume(AudioManager.STREAM_ALARM, maxVolume, 0);

        Uri alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (alarmUri == null) {
            alarmUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        }
        if (alarmUri == null) {
            restoreVolume(audio);
            call.reject("アラーム音が端末に設定されていません");
            return;
        }

        try {
            player = new MediaPlayer();
            player.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
            player.setDataSource(context, alarmUri);
            player.setLooping(true);
            player.prepare();
            player.start();
        } catch (IOException | IllegalStateException e) {
            stopInternal(true);
            call.reject("アラーム音の再生に失敗しました: " + e.getMessage());
            return;
        }

        startVibration(context);
        keepScreenOn(true);

        autoStop = () -> stopInternal(true);
        handler.postDelayed(autoStop, seconds * 1000L);

        JSObject result = new JSObject();
        result.put("seconds", seconds);
        result.put("volume", maxVolume);
        call.resolve(result);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopInternal(true);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        stopInternal(true);
        super.handleOnDestroy();
    }

    private int clampSeconds(Integer seconds) {
        if (seconds == null || seconds <= 0) return DEFAULT_SECONDS;
        return Math.min(seconds, MAX_SECONDS);
    }

    private synchronized void stopInternal(boolean restoreVolume) {
        if (autoStop != null) {
            handler.removeCallbacks(autoStop);
            autoStop = null;
        }
        if (player != null) {
            try {
                if (player.isPlaying()) player.stop();
            } catch (IllegalStateException ignored) {
                // 既に停止していればよい
            }
            player.release();
            player = null;
        }
        if (vibrator != null) {
            vibrator.cancel();
            vibrator = null;
        }
        keepScreenOn(false);
        if (restoreVolume) {
            AudioManager audio = (AudioManager) getContext()
                    .getSystemService(Context.AUDIO_SERVICE);
            if (audio != null) restoreVolume(audio);
        }
    }

    private void restoreVolume(AudioManager audio) {
        if (savedAlarmVolume >= 0) {
            audio.setStreamVolume(AudioManager.STREAM_ALARM, savedAlarmVolume, 0);
            savedAlarmVolume = -1;
        }
    }

    private void startVibration(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            VibratorManager manager = (VibratorManager) context
                    .getSystemService(Context.VIBRATOR_MANAGER_SERVICE);
            if (manager != null) vibrator = manager.getDefaultVibrator();
        } else {
            vibrator = (Vibrator) context.getSystemService(Context.VIBRATOR_SERVICE);
        }
        if (vibrator == null || !vibrator.hasVibrator()) {
            vibrator = null;
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createWaveform(VIBRATION_PATTERN, 0));
        } else {
            //noinspection deprecation
            vibrator.vibrate(VIBRATION_PATTERN, 0);
        }
    }

    private void keepScreenOn(boolean on) {
        if (getActivity() == null) return;
        getActivity().runOnUiThread(() -> {
            if (getActivity() == null) return;
            if (on) {
                getActivity().getWindow()
                        .addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                getActivity().getWindow()
                        .clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
    }
}
