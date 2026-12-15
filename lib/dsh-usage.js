import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {parseAccountModelId, parsePoolModelId} from './account-model-id.js';

// Token Stats is append-only. A corrected row replaces a live sample, never adds to it.
const valid = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
export async function aggregate(lines, now = Date.now()) {
  const rows = new Map();
  for await (const line of lines) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r.key !== 'string' || !r.key || !valid(r.ts) || r.ts > now + 60000) continue;
    const provider = typeof r.provider === 'string' && r.provider && r.provider !== 'all' ? r.provider : 'unknown';
    const raw = typeof r.model === 'string' ? r.model : '';
    const model = (parseAccountModelId(raw)?.model ?? parsePoolModelId(raw) ?? ((raw.startsWith('~account:') || raw.startsWith('~pool:')) ? 'unknown' : raw)) || 'unknown';
    rows.set(r.key, {provider,model,ts:r.ts, counts:[r.input,r.output,r.cacheRead,r.cacheWrite,r.reasoning].map(valid)});
  }
  const grouped = new Map();
  let trackingStartedAt = now;
  for (const {provider,model,ts,counts} of rows.values()) {
    if (!grouped.has(provider)) grouped.set(provider,Object.create(null));
    trackingStartedAt = Math.min(trackingStartedAt,ts);
    const day = new Date(ts).toISOString().slice(0,10);
    const models = grouped.get(provider)[day] ??= Object.create(null);
    const c = models[model] ??= {inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,reasoningTokens:0};
    c.inputTokens += counts[0]; c.outputTokens += counts[1]; c.cacheReadTokens += counts[2]; c.cacheWriteTokens += counts[3]; c.reasoningTokens += counts[4];
  }
  return {trackingStartedAt,providers:Array.from(grouped,([provider,days])=>({provider,days})).sort((a,b)=>a.provider.localeCompare(b.provider))};
}
let cache;
export async function globalUsage(path) {
  const info = await stat(path);
  const key = `${path}:${info.size}:${info.mtimeMs}`;
  if (cache?.key === key) return cache.result;
  const result = aggregate(createInterface({input:createReadStream(path,{encoding:'utf8'}),crlfDelay:Infinity}));
  cache = {key,result};
  try { return await result; } catch (error) { if(cache?.result===result) cache=undefined; throw error; }
}
