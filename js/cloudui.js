// Lista de arquivos da nuvem (mesma aparência no celular e no painel).
import { t } from './i18n.js';
import { escapeHtml, formatDate } from './ui.js';
import { formatSize, isMapFile } from './cloud.js';

const KIND = { kml: 'map', kmz: 'map', jpg: 'img', jpeg: 'img', png: 'img', heic: 'img', webp: 'img', gif: 'img', pdf: 'pdf', xls: 'sheet', xlsx: 'sheet', csv: 'sheet', ods: 'sheet', doc: 'doc', docx: 'doc', txt: 'doc', odt: 'doc', zip: 'zip', rar: 'zip', '7z': 'zip', shp: 'map', geojson: 'map', gpx: 'map' };

const icon = (name) => `<svg class="i" aria-hidden="true"><use href="icons/sprite.svg#${name}"/></svg>`;

export function fileItemHtml(m, { queued = false, canShare = false, isNew = false, i = 0, still = false, teamHtml = '' } = {}) {
  const who = [m.operator, m.team_label].filter(Boolean).join(' · ');
  const from = m.from === 'painel' ? t('cloud.fromPanel') : t('cloud.fromPhone');
  return `<li class="file-item ${isNew ? 'fresh' : ''} ${still ? 'still' : ''}" style="--i:${Math.min(i, 8)}" data-id="${escapeHtml(m.id)}">
    <div class="file-ico ${m.ext} k-${KIND[m.ext] || 'other'}">${escapeHtml((m.ext && m.ext !== 'bin' ? m.ext : 'arq').toUpperCase().slice(0, 4))}</div>
    <div class="file-body">
      <div class="file-name">${escapeHtml(m.name)}${isNew ? ` <span class="badge info">${escapeHtml(t('live.newTag'))}</span>` : ''}</div>
      <div class="muted small-text">${escapeHtml(formatSize(m.size))} · ${icon(m.from === 'painel' ? 'monitor' : 'phone')} ${escapeHtml(from)}${who ? ` · ${escapeHtml(who)}` : ''}</div>
      <div class="muted small-text">${
        queued
          ? `<span class="state waiting">${icon('clock')}${escapeHtml(t('cloud.queuedTag'))}</span>`
          : escapeHtml(formatDate(m.uploaded_at))
      }</div>
      ${teamHtml}
    </div>
    ${
      queued
        ? `<div class="file-actions"><button class="icon-btn small danger" data-act="cancel" type="button" title="${escapeHtml(t('cloud.cancel'))}">${icon('x')}</button></div>`
        : `<div class="file-actions">
      <button class="icon-btn small" data-act="download" type="button" title="${escapeHtml(t('cloud.download'))}">${icon('download')}</button>
      ${isMapFile(m) ? `<button class="icon-btn small" data-act="view" type="button" title="${escapeHtml(t('cloud.view'))}">${icon('map')}</button>` : ''}
      <button class="icon-btn small" data-act="rename" type="button" title="${escapeHtml(t('cloud.rename'))}">${icon('edit')}</button>
      ${canShare ? `<button class="icon-btn small" data-act="share" type="button" title="${escapeHtml(t('act.share'))}">${icon('share')}</button>` : ''}
      <button class="icon-btn small danger" data-act="delete" type="button" title="${escapeHtml(t('cloud.delete'))}">${icon('trash')}</button>
    </div>`
    }
  </li>`;
}
