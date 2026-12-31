/**
 * 应用入口
 * @module main
 */

import { ReadingSystem } from './ReadingSystem.js';
import { ThemeManager } from './ui/theme.js';
import { SupportModal } from './ui/modal.js';
import { SRTParser } from './utils/SRTParser.js';

function boot() {
  try {
    const themeManager = new ThemeManager({
      toggleBtn: document.getElementById('themeToggle'),
    });
    themeManager.init();

    const supportModal = new SupportModal({
      modal: document.getElementById('supportModal'),
      openBtn: document.getElementById('supportBtn'),
      closeBtn: document.getElementById('supportCloseBtn'),
    });
    supportModal.init();

    const readingSystem = new ReadingSystem();
    setupProofreadMode(readingSystem);

    if (window.__DEV__) {
      Object.assign(window, { readingSystem, themeManager, supportModal });
    }

    return { readingSystem, themeManager, supportModal };
  } catch (error) {
    console.error('Failed to initialize Tap:', error);
    document.body.replaceChildren();
    const box = document.createElement('div');
    box.style.cssText = 'padding:20px;color:#b91c1c;font-family:sans-serif';
    box.innerHTML = '<h2>应用初始化失败</h2><p>请检查浏览器控制台了解详细错误信息。</p>';
    document.body.appendChild(box);
    throw error;
  }
}

if (document.readyState === 'complete') {
  boot();
} else {
  window.addEventListener('load', boot, { once: true });
}

function setupProofreadMode(rs) {
  const toggleBtn = document.getElementById('proofreadToggleBtn');
  const closeBtn = document.getElementById('proofreadCloseBtn');
  const panel = document.getElementById('proofreadPanel');
  const statusEl = document.getElementById('prStatus');
  const offsetEl = document.getElementById('prOffset');
  const logEl = document.getElementById('prLog');

  if (!panel || !rs) return;

  const getLyrics = () => rs.state.currentLyrics || [];
  const getIdx = () => rs.state.currentLyricIndex ?? -1;
  let lastLogSig = '';

  const renderLog = (lyrics, activeIdx) => {
    if (!logEl) return;

    const modified = [];
    for (let i = 0; i < lyrics.length; i++) {
      const item = lyrics[i];
      if (item.start !== item.origStart || item.end !== item.origEnd) {
        modified.push({ i, item });
      }
    }

    const sig = `${rs.currentUnitKey}|${activeIdx}|${modified
      .map(({ item }) => `${item.index}:${item.start}:${item.end}`)
      .join(',')}`;
    if (sig === lastLogSig) return;
    lastLogSig = sig;

    logEl.replaceChildren();

    if (!rs.currentIsSRT) {
      const empty = document.createElement('div');
      empty.className = 'pr-log-empty';
      empty.textContent = '当前课程不是 SRT 字幕';
      logEl.appendChild(empty);
      return;
    }

    if (modified.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pr-log-empty';
      empty.textContent = '本课暂无调整记录';
      logEl.appendChild(empty);
      return;
    }

    for (const { i, item } of modified) {
      const row = document.createElement('div');
      row.className = 'pr-log-item' + (i === activeIdx ? ' active' : '');

      const text = document.createElement('span');
      text.className = 'pr-log-text';
      text.textContent = `#${item.index} ${item.english || item.rawText || ''}`;

      const diff = document.createElement('span');
      diff.className = 'pr-log-diff';
      diff.textContent = rs.adjuster.formatOffset(item);

      row.append(text, diff);
      row.addEventListener('click', () => {
        rs.player.seek(item.start);
        rs.player.play();
      });

      logEl.appendChild(row);
    }
  };

  const updateStatus = () => {
    const lyrics = getLyrics();
    const idx = getIdx();
    const item = lyrics[idx];
    const count = rs.adjuster.getModifiedCount(lyrics);

    if (!rs.currentIsSRT) {
      statusEl.textContent = '当前课程不是 SRT 字幕';
      offsetEl.textContent = '';
      renderLog([], -1);
      return;
    }

    if (!item) {
      statusEl.textContent = `未选中句子 | 本课已改 ${count} 句`;
      offsetEl.textContent = '';
    } else {
      statusEl.textContent =
        `#${item.index}  ${SRTParser.formatTime(item.start)} → ${SRTParser.formatTime(item.end)}  (已改 ${count} 句)`;
      offsetEl.textContent = rs.adjuster.formatOffset(item);
    }

    renderLog(lyrics, idx);
  };

  const setEnabled = (on) => {
    rs.adjuster.enabled = on;
    document.body.classList.toggle('proofread-mode', on);
    if (on) {
      lastLogSig = '';
      updateStatus();
    }
  };

  const preview = (item, target) => {
    if (!item) return;
    const seekTo = target === 'end'
      ? Math.max(item.start, item.end - 0.8)
      : item.start;
    rs.player.seek(seekTo);
    rs.player.play();
  };

  const handleNudge = (target, delta) => {
    if (!rs.currentIsSRT) {
      rs.toast.show('当前不是 SRT 字幕');
      return;
    }
    const lyrics = getLyrics();
    const idx = getIdx();
    const item = rs.adjuster.nudgeLine(rs.currentUnitKey, lyrics, idx, target, delta);
    if (!item) {
      rs.toast.show('请先播放或点击一句字幕');
      return;
    }
    preview(item, target);
    updateStatus();
  };

  toggleBtn?.addEventListener('click', () => setEnabled(!rs.adjuster.enabled));
  closeBtn?.addEventListener('click', () => setEnabled(false));

  panel.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-pr]');
    if (!btn) return;
    const action = btn.dataset.pr;

    if (action.includes(':')) {
      const [target, deltaStr] = action.split(':');
      handleNudge(target, parseFloat(deltaStr));
      return;
    }

    const lyrics = getLyrics();
    if (action === 'export-srt') {
      const name = rs.currentUnitKey.split('/').pop() || 'fixed.srt';
      rs.adjuster.exportSRT(name, lyrics);
      rs.toast.show('已导出修正版 SRT');
    } else if (action === 'export-diff') {
      rs.adjuster.exportDiffLog(rs.currentUnitKey.split('/').pop() || 'lesson', lyrics);
    } else if (action === 'export-all') {
      rs.adjuster.exportAllRecords();
    } else if (action === 'reset') {
      if (confirm('确定清空本课所有校对记录吗？')) {
        rs.adjuster.resetUnit(rs.currentUnitKey, lyrics);
        lastLogSig = '';
        updateStatus();
        rs.toast.show('已重置本课记录');
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;

    if (e.altKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      setEnabled(!rs.adjuster.enabled);
      return;
    }

    if (!rs.adjuster.enabled || !rs.currentIsSRT) return;

    const step = e.shiftKey ? 0.5 : 0.1;
    if (e.key === '[') { e.preventDefault(); handleNudge('start', -step); }
    else if (e.key === ']') { e.preventDefault(); handleNudge('start', step); }
    else if (e.key === ',') { e.preventDefault(); handleNudge('end', -step); }
    else if (e.key === '.') { e.preventDefault(); handleNudge('end', step); }
  });

  setInterval(() => {
    if (rs.adjuster.enabled) updateStatus();
  }, 250);
}