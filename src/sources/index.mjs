import { fetchTg } from './tg.mjs';
import { fetchDiscourse } from './discourse.mjs';
import { fetchV2ex } from './v2ex.mjs';
import { fetchGeneric } from './generic.mjs';
import { fetchRss } from './rss.mjs';

/**
 * 适配器表。v2 只需要一个列表适配器：tg。
 *
 * 其余几个是 v1 留下的直抓适配器，config/sources.json 里默认全部 enabled=false。
 * 想临时加回 V2EX / 1A2X 时改配置就能用，不必改代码。
 */
const ADAPTERS = {
  tg: fetchTg,
  discourse: fetchDiscourse,
  v2ex: fetchV2ex,
  generic: fetchGeneric,
  rss: fetchRss,
};

export function getAdapter(kind) {
  const fn = ADAPTERS[kind];
  if (!fn) throw new Error(`unknown adapter kind: ${kind}`);
  return fn;
}