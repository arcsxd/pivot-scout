// Onde ficam o site e os dados. Ajuste aqui se mudar o nome dos repositórios.
export const SITE_OWNER = 'arcsxd';
export const SITE_REPO = 'pivot-scout';
export const DATA_OWNER = 'arcsxd';
export const DATA_REPO = 'pivot-scout-data';

// Faixas de precisão do GPS (metros) para as cores verde / amarelo / vermelho.
export const ACC_GOOD = 5;
export const ACC_OK = 10;

// Cada ponto é apagado 24 h depois de chegar na nuvem.
export const POINT_TTL_MS = 24 * 60 * 60 * 1000;

// Versão mostrada no app e no painel. Ao publicar, aumente aqui E em sw.js (VERSION).
export const APP_VERSION = 'v16';
