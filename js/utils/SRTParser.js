// js/utils/SRTParser.js

const SRT_TIME_REGEX = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/;
const roundMs = (t) => Math.max(0, Math.round(t * 1000) / 1000);

export class SRTParser {
  static timeToSeconds(timeStr) {
    const match = timeStr.trim().match(SRT_TIME_REGEX);
    if (!match) return 0;
    const [, h, m, s, ms] = match;
    return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
  }

  static formatTime(seconds) {
    const totalMs = Math.max(0, Math.round(seconds * 1000));
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const s = totalSec % 60;
    const totalMin = Math.floor(totalSec / 60);
    const m = totalMin % 60;
    const h = Math.floor(totalMin / 60);
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
  }

  /**
   * @param {string} srtText
   * @param {number} [timeOffset=0]
   */
  static parse(srtText, timeOffset = 0) {
    if (!srtText || typeof srtText !== 'string') return [];

    const normalized = srtText
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');

    const blocks = normalized.trim().split(/\n{2,}/);
    const lyrics = [];

    for (const block of blocks) {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length < 2) continue;

      const timeLineIdx = lines[0].includes('-->') ? 0 : 1;
      const timeLine = lines[timeLineIdx];
      if (!timeLine || !timeLine.includes('-->')) continue;

      const [startStr, endStr] = timeLine.split('-->');
      const start = roundMs(this.timeToSeconds(startStr) - timeOffset);
      const end = Math.max(roundMs(start + 0.1), roundMs(this.timeToSeconds(endStr) - timeOffset));

      const textLines = lines.slice(timeLineIdx + 1);
      if (!textLines.length) continue;

      let english = '';
      let chinese = '';
      if (textLines.length >= 2) {
        english = textLines[0];
        chinese = textLines.slice(1).join('\n');
      } else {
        [english = '', chinese = ''] = textLines[0].split('|').map((p) => p.trim());
      }
      if (!english) continue;

      lyrics.push({
        index: lyrics.length + 1,
        time: start,                   // 对齐 LRCParser，同时给 LyricsView 用
        start,                         // 当前生效开始时间
        end,                           // 当前生效结束时间
        origStart: start,              // 原始开始时间（记录 diff）
        origEnd: end,                  // 原始结束时间
        english,                       // 对齐 LRCParser（放日文）
        chinese,                       // 对齐 LRCParser（放中文）
        fullText: textLines.join(' | '),
        rawText: textLines.join('\n'), // 导出 SRT 时原样保留换行
      });
    }

    return lyrics.sort((a, b) => a.start - b.start);
  }

  static findLyricIndexByTime(lyrics, currentTime) {
    if (!Array.isArray(lyrics) || lyrics.length === 0) return -1;
    for (let i = lyrics.length - 1; i >= 0; i--) {
      if (currentTime >= lyrics[i].start) return i;
    }
    return -1;
  }

  /**
   * 对齐 LRCParser 返回 { startTime, endTime, index }
   */
  static getSentenceBoundaries(lyrics, index, audioDuration = 0) {
    if (!Array.isArray(lyrics) || index < 0 || index >= lyrics.length) return null;
    const item = lyrics[index];
    return {
      startTime: item.start,
      endTime: Math.min(item.end, audioDuration > 0 ? audioDuration : item.end),
      index,
    };
  }

  static stringify(lyrics) {
    return (
      lyrics
        .map((item, i) =>
          [
            i + 1,
            `${this.formatTime(item.start)} --> ${this.formatTime(item.end)}`,
            item.rawText ?? item.english,
          ].join('\n')
        )
        .join('\n\n') + '\n'
    );
  }
}