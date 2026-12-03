// Lista de arquivos da nuvem (mesma aparência no celular e no painel).
import { t } from './i18n.js';
import { escapeHtml, formatDate } from './ui.js';
import { formatRemaining, lifeLeft } from './expiry.js';
import { formatSize } from './cloud.js';

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons/sprite.svg#${name}"/></svg>`;

export function fileItemHtml(m, { queued = false, canShare = false, isNew = false, i = 0 } = {}) {
  const who = [m.operator, m.team_label].filter(Boolean).join(' · ');
  const from = m.from === 'painel' ? t('cloud.fromPanel') : t('cloud.fromPhone');
  const now = Date.now();
  const life = queued ? 1 : lifeLeft(m, now);
  return `<li class="file-item ${isNew ? 'fresh' : ''}" style="--i:${Math.min(i, 8)}" data-id="${escapeHtml(m.id)}">
    <div class="file-ico ${m.ext}">${escapeHtml((m.ext || '').toUpperCase())}</div>
    <div class="file-body">
      <div class="file-name">${escapeHtml(m.name)}${isNew ? ` <span class="badge info">${escapeHtml(t('live.newTag'))}</span>` : ''}</div>
      <div class="muted small-text">${escapeHtml(formatSize(m.size))} · ${icon(m.from === 'painel' ? 'monitor' : 'phone')} ${escapeHtml(from)}${who ? ` · ${escapeHtml(who)}` : ''}</div>
      <div class="muted small-text">${
        queued
          ? `<span class="state waiting">${icon('clock')}${escapeHtml(t('cloud.queuedTag'))}</span>`
          : `${escapeHtml(formatDate(m.uploaded_at))} · ${icon('hourglass')} ${escapeHtml(t('exp.in', { t: formatRemaining(m, now) }))}`
      }</div>
      ${queued ? '' : `<span class="life" style="width:${(life * 100).toFixed(1)}%"></span>`}
    </div>
    ${
      queued
        ? ''
        : `<div class="file-actions">
      <button class="icon-btn small" data-act="download" type="button" title="${escapeHtml(t('cloud.download'))}">${icon('download')}</button>
      <button class="icon-btn small" data-act="view" type="button" title="${escapeHtml(t('cloud.view'))}">${icon('map')}</button>
      ${canShare ? `<button class="icon-btn small" data-act="share" type="button" title="${escapeHtml(t('act.share'))}">${icon('share')}</button>` : ''}
      <button class="icon-btn small danger" data-act="delete" type="button" title="${escapeHtml(t('cloud.delete'))}">${icon('trash')}</button>
    </div>`
    }
  </li>`;
}
