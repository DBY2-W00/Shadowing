// js/utils/SubtitleAdjuster.js
import { SRTParser } from './utils/SRTParser.js';

const STORAGE_PREFIX = 'srt_adjust_';
const roundMs = t => Math.max(0, Math.round(t * 1000) / 1000);
const roundDelta = t => Math.round(t * 1000) / 1000;

export class SubtitleAdjuster {
  constructor() {
    this.enabled = false; // 默认关闭（校对模式平时隐藏）
  }

  getStorageKey(unitKey) {
    return `${STORAGE_PREFIX}${unitKey}`;
  }

  /**
   * 把 localStorage 里保存的微调记录应用到刚解析的字幕上
   */
  applyPatches(unitKey, lyrics) {
    if (!unitKey || !lyrics?.length) return 0;
    try {
      const raw = localStorage.getItem(this.getStorageKey(unitKey));
      if (!raw) return 0;
      const patches = JSON.parse(raw);
      let count = 0;

      for (const item of lyrics) {
        const p = patches[item.index];
        if (p) {
          item.start = roundMs(p.start);
          item.time = item.start; // 同步兼容 LRC 的 time 字段
          item.end = Math.max(roundMs(item.start + 0.1), roundMs(p.end));
          count++;
        }
      }
      return count;
    } catch (e) {
      console.warn('[SubtitleAdjuster] 读取记录失败:', e);
      return 0;
    }
  }

  /**
   * 保存当前课的修改（只存与原始时间不同的句子）
   */
  savePatches(unitKey, lyrics) {
    if (!unitKey) return;
    const patches = {};
    for (const item of lyrics) {
      if (item.start !== item.origStart || item.end !== item.origEnd) {
        patches[item.index] = { start: item.start, end: item.end };
      }
    }
    if (Object.keys(patches).length > 0) {
      localStorage.setItem(this.getStorageKey(unitKey), JSON.stringify(patches));
    } else {
      localStorage.removeItem(this.getStorageKey(unitKey));
    }
  }

  /**
   * 微调单句：target = 'start' | 'end' | 'both'
   */
  nudgeLine(unitKey, lyrics, idx, target, delta) {
    const item = lyrics?.[idx];
    if (!item) return null;

    if (target === 'start' || target === 'both') {
      item.start = roundMs(item.start + delta);
      item.time = item.start;
    }
    if (target === 'end' || target === 'both') {
      item.end = roundMs(item.end + delta);
    }
    if (item.end < item.start + 0.1) {
      item.end = roundMs(item.start + 0.1);
    }

    this.savePatches(unitKey, lyrics);
    return item;
  }

  /**
   * 整课统一平移（适合整篇 SRT 都偏快/偏慢的情况）
   */
  nudgeAll(unitKey, lyrics, delta) {
    if (!lyrics?.length) return;
    for (const item of lyrics) {
      item.start = roundMs(item.start + delta);
      item.time = item.start;
      item.end = Math.max(roundMs(item.start + 0.1), roundMs(item.end + delta));
    }
    this.savePatches(unitKey, lyrics);
  }

  /**
   * 重置本课（覆盖原 SRT 文件后记得点一下重置清空旧记录）
   */
  resetUnit(unitKey, lyrics) {
    if (lyrics) {
      for (const item of lyrics) {
        item.start = item.origStart;
        item.time = item.origStart;
        item.end = item.origEnd;
      }
    }
    if (unitKey) {
      localStorage.removeItem(this.getStorageKey(unitKey));
    }
  }

  getModifiedCount(lyrics) {
    if (!lyrics?.length) return 0;
    return lyrics.filter(i => i.start !== i.origStart || i.end !== i.origEnd).length;
  }

  formatOffset(item) {
    if (!item) return '';
    const ds = roundDelta(item.start - item.origStart);
    const de = roundDelta(item.end - item.origEnd);
    const parts = [];
    if (ds !== 0) parts.push(`起${ds > 0 ? '+' : ''}${ds.toFixed(1)}s`);
    if (de !== 0) parts.push(`止${de > 0 ? '+' : ''}${de.toFixed(1)}s`);
    return parts.join(' ');
  }

  /**
   * 下载文本文件辅助方法
   */
  download(filename, content) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /**
   * 导出修正后的完整 SRT
   */
  exportSRT(filename, lyrics) {
    const safeName = filename.endsWith('.srt') ? filename : `${filename}.srt`;
    this.download(safeName, SRTParser.stringify(lyrics));
  }

  /**
   * 导出当前课的修改清单（方便回头人工核对）
   */
  exportDiffLog(unitKey, lyrics) {
    const lines = [`# 字幕校对记录: ${unitKey}`, ''];
    for (const item of lyrics) {
      const ds = roundDelta(item.start - item.origStart);
      const de = roundDelta(item.end - item.origEnd);
      if (ds === 0 && de === 0) continue;

      lines.push(
        `[#${item.index}] ${item.english}`,
        `  start: ${SRTParser.formatTime(item.origStart)} -> ${SRTParser.formatTime(item.start)} (${ds >= 0 ? '+' : ''}${ds.toFixed(2)}s)`,
        `  end:   ${SRTParser.formatTime(item.origEnd)} -> ${SRTParser.formatTime(item.end)} (${de >= 0 ? '+' : ''}${de.toFixed(2)}s)`,
        ''
      );
    }
    if (lines.length === 2) {
      alert('本课还没有微调记录');
      return;
    }
    this.download(`${unitKey}.diff.txt`, lines.join('\n'));
  }

  /**
   * 导出所有课的记录（JSON），方便你以后有空统一批量处理
   */
  exportAllRecords() {
    const all = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) {
        all[k.slice(STORAGE_PREFIX.length)] = JSON.parse(localStorage.getItem(k));
      }
    }
    if (Object.keys(all).length === 0) {
      alert('没有任何课程的校对记录');
      return;
    }
    this.download('srt-adjust-all.json', JSON.stringify(all, null, 2));
  }
}