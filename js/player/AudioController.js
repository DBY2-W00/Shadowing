/**
 * HTMLAudioElement + Web Audio 内存精确切片封装
 * 单句循环/点读/跟读时将目标句裁为短 WAV Blob 交给 <audio> 原生播放/循环，
 * 兼顾毫秒级精准度、切后台稳定循环、倍速不变调。
 * @module player/AudioController
 */

import { addClass, on, removeClass, setText, toggleClass } from '../utils/dom.js';
import { clamp, formatTime, throttle } from '../utils/helpers.js';

/**
 * 从 AudioBuffer 裁剪 [startSec, endSec] 并编码为 16-bit PCM WAV Blob
 * 头尾加 5ms 淡入淡出，避免循环接缝出现“咔哒”声
 */
function encodeWavBlob(audioBuffer, startSec, endSec) {
  const sampleRate = audioBuffer.sampleRate;
  const totalSamples = audioBuffer.length;
  const startSample = clamp(Math.floor(startSec * sampleRate), 0, Math.max(0, totalSamples - 1));
  const endSample = clamp(Math.ceil(endSec * sampleRate), startSample + 1, totalSamples);
  const frameCount = endSample - startSample;
  const numChannels = Math.min(2, audioBuffer.numberOfChannels);
  const bytesPerSample = 2;
  const dataLength = frameCount * numChannels * bytesPerSample;

  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // WAV 文件头
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataLength, true);

  const channels = [];
  for (let ch = 0; ch < numChannels; ch += 1) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  // 5ms 淡入淡出防爆音
  const fadeFrames = Math.min(Math.floor(sampleRate * 0.005), Math.floor(frameCount / 4));
  let offset = 44;

  for (let i = 0; i < frameCount; i += 1) {
    let gain = 1;
    if (fadeFrames > 0) {
      if (i < fadeFrames) {
        gain = i / fadeFrames;
      } else if (i >= frameCount - fadeFrames) {
        gain = (frameCount - 1 - i) / fadeFrames;
      }
    }

    for (let ch = 0; ch < numChannels; ch += 1) {
      let sample = channels[ch][startSample + i] * gain;
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export class AudioController {
  /**
   * @param {Object} options
   * @param {HTMLAudioElement} options.audio
   * @param {HTMLElement} [options.playBtn]
   * @param {HTMLElement} [options.progressBar]
   * @param {HTMLElement} [options.currentTimeEl]
   * @param {HTMLElement} [options.durationEl]
   * @param {(currentTime: number, duration: number) => void} [options.onTick]
   * @param {(currentTime: number) => void} [options.onPersist]
   * @param {() => void} [options.onEnded] 整课音频播放结束时触发
   * @param {() => void} [options.onClipEnded] 单句切片播放结束时触发（仅非 loop 切片）
   * @param {() => void} [options.onWaitingResume] 跟读等待期间点击播放按钮时触发
   * @param {() => void} [options.onLoaded] 音频加载完成（元数据就绪）后触发
   * @param {() => void} [options.onPlay] 开始播放时触发
   * @param {(time: number, wasPlaying: boolean) => void} [options.onSeek] 用户点击或拖动进度条时触发
   */
  constructor(options) {
    this.audio = options.audio;
    this.playBtn = options.playBtn;
    this.progressBar = options.progressBar;
    this.currentTimeEl = options.currentTimeEl;
    this.durationEl = options.durationEl;
    this.onTick = options.onTick;
    this.onPersist = options.onPersist;
    this.onEnded = options.onEnded;
    this.onClipEnded = options.onClipEnded;
    this.onWaitingResume = options.onWaitingResume;
    this.onLoaded = options.onLoaded;
    this.onPlay = options.onPlay;
    this.onSeek = options.onSeek;

    this.dragging = false;
    this.dragTargetTime = 0;
    this.ignoreNextClick = false;
    this.pendingTime = 0;
    this.rate = 1;
    this.waiting = false;
    this.rafId = null;

    // 整课音频与内存切片状态
    this.sourceUrl = '';
    this.fullDuration = 0;
    this.fullLoop = false;
    this.audioCtx = null;
    this.audioBuffer = null;
    this.decodeAbort = null;
    this.clip = null; // { start, end, duration, loop, url }
    this.swappingSrc = false;

    this.abort = new AbortController();

    this.#bind();
  }

  get currentTime() {
    if (!this.audio) return 0;
    if (this.clip) {
      return clamp(this.clip.start + this.audio.currentTime, this.clip.start, this.clip.end);
    }
    return this.audio.currentTime ?? 0;
  }

  get duration() {
    if (this.fullDuration > 0) return this.fullDuration;
    if (this.audioBuffer?.duration > 0) return this.audioBuffer.duration;
    return this.clip ? this.clip.end : (this.audio?.duration ?? 0);
  }

  get paused() {
    return this.audio?.paused ?? true;
  }

  get inClip() {
    return this.clip !== null;
  }

  get hasBuffer() {
    return this.audioBuffer !== null;
  }

  /**
   * @param {string} url
   * @param {{loop?: boolean, playbackRate?: number, startTime?: number}} [options]
   */
  setSrc(url, options = {}) {
    if (!this.audio) return;

    const rate = Number.isFinite(options.playbackRate) ? options.playbackRate : this.rate;
    this.rate = rate;
    this.sourceUrl = url;
    this.fullDuration = 0;
    this.fullLoop = Boolean(options.loop);

    this.#stopTickLoop();
    this.#abortDecode();
    this.#clearClip();
    this.audioBuffer = null;

    this.swappingSrc = true;
    this.audio.pause();
    // 换源时浏览器会把 playbackRate 重置为 defaultPlaybackRate，需同步默认值
    this.audio.defaultPlaybackRate = rate;
    this.audio.src = url;
    this.audio.loop = this.fullLoop;
    this.#applyRate(rate);
    this.pendingTime = Number.isFinite(options.startTime) ? options.startTime : 0;
    this.setDisabled(true);
    this.setProgress(0);
    this.audio.load();
    // load() 会同步重置倍速，这里补一次
    this.#applyRate(rate);
    this.swappingSrc = false;

    // 后台异步解码整课音频，供单句循环/点读/跟读毫秒级切片
    if (url) {
      this.#loadAndDecodeBuffer(url);
    }
  }

  setLoop(enabled) {
    this.fullLoop = Boolean(enabled);
    if (this.audio && !this.clip) {
      this.audio.loop = this.fullLoop;
    }
  }

  setRate(rate) {
    if (!Number.isFinite(rate)) return;
    this.rate = rate;
    if (!this.audio) return;
    this.audio.defaultPlaybackRate = rate;
    this.#applyRate(rate);
  }

  /**
   * 播放精确切片 [start, end]。解码未完成时返回 false，由上层兜底。
   * @param {number} start
   * @param {number} end
   * @param {{loop?: boolean, autoplay?: boolean}} [options]
   * @returns {boolean}
   */
  playClip(start, end, options = {}) {
    if (!this.audio || !this.audioBuffer) return false;

    const total = this.audioBuffer.duration;
    const safeStart = clamp(Number(start), 0, Math.max(0, total - 0.02));
    const safeEnd = clamp(Number(end), safeStart + 0.02, total);
    if (!Number.isFinite(safeStart) || !Number.isFinite(safeEnd) || safeEnd <= safeStart) {
      return false;
    }

    const loop = Boolean(options.loop);
    const autoplay = options.autoplay !== false;

    const blob = encodeWavBlob(this.audioBuffer, safeStart, safeEnd);
    const url = URL.createObjectURL(blob);

    this.#stopTickLoop();
    this.swappingSrc = true;
    this.#clearClip();
    this.clip = {
      start: safeStart,
      end: safeEnd,
      duration: safeEnd - safeStart,
      loop,
      url,
    };

    this.pendingTime = 0;
    this.audio.defaultPlaybackRate = this.rate;
    this.audio.src = url;
    this.audio.loop = loop;
    this.#applyRate(this.rate);
    this.setDisabled(false);
    this.swappingSrc = false;

    this.updateProgress(true);
    if (autoplay) {
      this.play();
    } else {
      this.updatePlayButton();
    }
    return true;
  }

  /**
   * 退出切片模式，切回整课音频
   * @param {{resume?: boolean, time?: number}} [options]
   */
  exitClip(options = {}) {
    if (!this.audio || !this.clip) return;

    const target = Number.isFinite(options.time) ? options.time : this.currentTime;
    const resume = Boolean(options.resume);

    this.#stopTickLoop();
    this.swappingSrc = true;
    this.#clearClip();
    this.pendingTime = clamp(target, 0, this.duration > 0 ? this.duration : target);
    this.audio.defaultPlaybackRate = this.rate;
    this.audio.src = this.sourceUrl;
    this.audio.loop = this.fullLoop;
    this.#applyRate(this.rate);
    this.audio.load();
    this.#applyRate(this.rate);
    this.swappingSrc = false;

    if (resume) {
      this.play();
    } else {
      this.updatePlayButton();
    }
  }

  seekClipStart() {
    if (!this.audio || !this.clip) return;
    this.audio.currentTime = 0;
    this.updateProgress(true);
  }

  async play() {
    if (!this.audio) return;
    try {
      await this.audio.play();
    } catch (error) {
      if (error?.name !== 'AbortError') {
        console.warn('Audio play failed:', error);
      }
    }
  }

  pause() {
    this.audio?.pause();
  }

  toggle() {
    if (this.waiting && this.onWaitingResume) {
      this.onWaitingResume();
      return;
    }
    if (this.paused) {
      this.play();
    } else {
      this.pause();
    }
  }

  seek(time) {
    if (!this.audio || !Number.isFinite(time)) return;
    if (this.clip) {
      if (time >= this.clip.start && time <= this.clip.end) {
        this.audio.currentTime = clamp(time - this.clip.start, 0, this.clip.duration);
        this.updateProgress(true);
      } else {
        this.exitClip({ resume: !this.paused, time });
      }
      return;
    }
    const duration = this.duration;
    const max = Number.isFinite(duration) && duration > 0 ? duration : time;
    this.audio.currentTime = clamp(time, 0, max);
    this.updateProgress(true);
  }

  reset() {
    if (!this.audio) return;
    this.#stopTickLoop();
    this.#abortDecode();
    this.#clearClip();
    this.audioBuffer = null;
    this.sourceUrl = '';
    this.fullDuration = 0;
    this.setWaiting(false);
    this.swappingSrc = true;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.swappingSrc = false;
    this.pendingTime = 0;
    this.setProgress(0);
    this.setDisabled(true);
    this.updatePlayButton();
    setText(this.currentTimeEl, '0:00');
    setText(this.durationEl, '0:00');
  }

  setDisabled(disabled) {
    if (!this.playBtn) return;
    this.playBtn.disabled = disabled;
    this.playBtn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  }

  updatePlayButton() {
    if (!this.playBtn) return;
    const playing = !this.paused;
    toggleClass(this.playBtn, 'playing', playing && !this.waiting);
    toggleClass(this.playBtn, 'waiting', this.waiting);

    const label = this.waiting ? '跟读等待中，点击继续播放' : playing ? '暂停' : '播放';
    this.playBtn.setAttribute('aria-label', label);
  }

  /**
   * 跟读等待状态：显示等待图标，并提示点击可提前继续
   * @param {boolean} waiting
   */
  setWaiting(waiting) {
    const next = Boolean(waiting);
    if (next === this.waiting) return;
    this.waiting = next;
    this.updatePlayButton();
  }

  updateProgress(force = false) {
    if (!this.audio || (this.dragging && !force)) return;
    const duration = this.duration;
    const current = this.currentTime;
    const percent = duration > 0 ? clamp((current / duration) * 100, 0, 100) : 0;
    this.setProgress(percent);
    setText(this.currentTimeEl, formatTime(current));
  }

  setProgress(percent) {
    this.progressBar?.style.setProperty('--progress', `${percent}%`);
  }

  destroy() {
    this.abort.abort();
    this.reset();
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => { });
      this.audioCtx = null;
    }
  }

  #bind() {
    const signal = this.abort.signal;

    if (this.playBtn) {
      on(this.playBtn, 'click', () => this.toggle(), { signal });
    }

    if (this.progressBar) {
      const calcTimeByClientX = (clientX) => {
        const duration = this.duration;
        if (!this.audio || !duration) return null;
        const rect = this.progressBar.getBoundingClientRect();
        const percent = clamp((clientX - rect.left) / rect.width, 0, 1);
        return { percent, time: percent * duration };
      };

      const previewTime = (percent, time) => {
        this.dragTargetTime = time;
        this.setProgress(percent * 100);
        setText(this.currentTimeEl, formatTime(time));
      };

      const commitSeek = (time) => {
        const wasPlaying = !this.paused;
        if (this.clip) {
          this.onSeek?.(time, wasPlaying);
          return;
        }
        this.seek(time);
        this.onSeek?.(time, wasPlaying);
      };

      on(this.progressBar, 'click', (event) => {
        if (this.ignoreNextClick) {
          this.ignoreNextClick = false;
          return;
        }
        const calc = calcTimeByClientX(event.clientX);
        if (!calc) return;
        commitSeek(calc.time);
      }, { signal });

      on(this.progressBar, 'pointerdown', (event) => {
        const calc = calcTimeByClientX(event.clientX);
        if (!calc) return;
        this.dragging = true;
        addClass(this.progressBar, 'dragging');
        this.progressBar.setPointerCapture(event.pointerId);
        previewTime(calc.percent, calc.time);
      }, { signal, passive: true });

      on(this.progressBar, 'pointermove', (event) => {
        if (!this.dragging) return;
        const calc = calcTimeByClientX(event.clientX);
        if (!calc) return;
        previewTime(calc.percent, calc.time);
      }, { signal, passive: true });

      const endDrag = (event) => {
        if (!this.dragging) return;
        this.dragging = false;
        removeClass(this.progressBar, 'dragging');
        if (event?.pointerId != null) {
          try {
            this.progressBar.releasePointerCapture(event.pointerId);
          } catch {
            // already released
          }
        }
        this.ignoreNextClick = true;
        setTimeout(() => {
          this.ignoreNextClick = false;
        }, 0);
        commitSeek(this.dragTargetTime);
        this.onPersist?.(this.dragTargetTime);
      };

      on(this.progressBar, 'pointerup', endDrag, { signal, passive: true });
      on(this.progressBar, 'pointercancel', endDrag, { signal, passive: true });
    }

    if (!this.audio) return;

    const runTick = () => {
      if (!this.audio || this.audio.seeking || this.swappingSrc) return;
      this.updateProgress();
      this.onTick?.(this.currentTime, this.duration);
    };

    // timeupdate 保留作兜底（锁屏或切后台时 rAF 会暂停）
    const tick = throttle(runTick, 1000 / 30);

    on(this.audio, 'timeupdate', tick, { signal });
    on(this.audio, 'loadedmetadata', () => {
      if (this.clip) {
        this.#applyRate(this.rate);
        this.setDisabled(false);
        this.updateProgress();
        return;
      }
      this.fullDuration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
      this.#applyPendingTime();
      this.setDisabled(false);
      this.onLoaded?.();
    }, { signal });
    on(this.audio, 'canplay', () => this.setDisabled(false), { signal });
    on(this.audio, 'loadstart', () => {
      if (!this.clip) this.setDisabled(true);
    }, { signal });
    on(this.audio, 'play', () => {
      if (this.swappingSrc) return;
      this.updatePlayButton();
      this.#startTickLoop(runTick);
      this.onPlay?.();
    }, { signal });
    on(this.audio, 'playing', () => {
      if (this.swappingSrc) return;
      this.#startTickLoop(runTick);
    }, { signal });
    on(this.audio, 'pause', () => {
      if (this.swappingSrc) return;
      this.#stopTickLoop();
      this.updatePlayButton();
      this.onPersist?.(this.currentTime);
    }, { signal });
    on(this.audio, 'ended', () => {
      if (this.swappingSrc) return;
      this.#stopTickLoop();
      this.updatePlayButton();
      if (this.clip) {
        this.onClipEnded?.();
        return;
      }
      this.onEnded?.();
    }, { signal });
    on(this.audio, 'error', () => {
      if (this.swappingSrc) return;
      this.#stopTickLoop();
      this.setDisabled(true);
    }, { signal });
  }

  #startTickLoop(runTick) {
    this.#stopTickLoop();
    const step = () => {
      if (!this.audio || this.audio.paused) {
        this.rafId = null;
        return;
      }
      runTick();
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  #stopTickLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  #ensureAudioContext() {
    if (!this.audioCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.audioCtx = new AudioCtx();
    }
    return this.audioCtx;
  }

  async #loadAndDecodeBuffer(url) {
    const controller = new AbortController();
    this.decodeAbort = controller;

    try {
      const ctx = this.#ensureAudioContext();
      if (!ctx) return;

      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return;

      const arrayBuf = await res.arrayBuffer();
      if (controller.signal.aborted || this.sourceUrl !== url) return;

      const decoded = await ctx.decodeAudioData(arrayBuf);
      if (controller.signal.aborted || this.sourceUrl !== url) return;

      this.audioBuffer = decoded;
      if (!this.fullDuration && decoded.duration > 0) {
        this.fullDuration = decoded.duration;
        setText(this.durationEl, formatTime(this.fullDuration));
      }
    } catch (error) {
      if (error?.name === 'AbortError') return;
      console.warn('Web Audio 解码失败，回退普通播放模式:', error);
    } finally {
      if (this.decodeAbort === controller) {
        this.decodeAbort = null;
      }
    }
  }

  #abortDecode() {
    this.decodeAbort?.abort();
    this.decodeAbort = null;
  }

  #clearClip() {
    if (this.clip?.url) {
      URL.revokeObjectURL(this.clip.url);
    }
    this.clip = null;
  }

  /**
   * 写入倍速：浏览器不支持该倍速时会抛 NotSupportedError，需容错避免中断换源
   */
  #applyRate(rate) {
    if (!this.audio) return;
    try {
      this.audio.playbackRate = rate;
    } catch (error) {
      console.warn(`Failed to set playback rate ${rate}:`, error);
    }
  }

  #applyPendingTime() {
    setText(this.durationEl, formatTime(this.fullDuration || this.duration));

    if (this.pendingTime > 0 && this.fullDuration > 0) {
      const target = Math.min(this.pendingTime, Math.max(0, this.fullDuration - 0.05));
      if (Number.isFinite(target)) {
        this.audio.currentTime = target;
      }
      this.pendingTime = 0;
    }

    this.updateProgress();
  }
}