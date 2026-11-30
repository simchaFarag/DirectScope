/**
 * Automatic check of site photos (server/src/lib/imageCheck.ts): the server sends each work photo to a vision model in
 * the background and keeps its findings. useImageCheck(src) gives them for a photo: requests from all photos
 * on screen are batched into one GET /api/uploads/checks, and photos still being checked are asked about again
 * every 20 seconds while they're shown. Photos that aren't uploads (or weren't checked) give undefined.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { api, getToken } from './api';

/** defect = something in the work to fix · site = something on the site to sort out · stage = doesn't fit its stage */
export type Finding = { kind: 'defect' | 'site' | 'stage'; text: string };
export type ImageCheck = { status: 'pending' | 'done' | 'failed'; findings: Finding[] | null };

const POLL_MS = 20_000;
/** the file path without the signature, which changes daily */
const keyOf = (src: string) => src.replace(/[?#].*$/, '');
const isUpload = (src?: string): src is string => !!src && /^\/uploads\//.test(src) && src.includes('?');

const checks = new Map<string, ImageCheck | null>(); // null = asked, nothing to show
const listeners = new Set<() => void>();
const watching = new Map<string, { src: string; n: number }>();
const queued = new Map<string, string>();
let timer: number | undefined;

function emit() {
  listeners.forEach((l) => l());
}

function flushSoon() {
  if (timer === undefined) timer = window.setTimeout(flush, 50);
}

async function flush() {
  timer = undefined;
  const batch = [...queued.entries()].slice(0, 60);
  batch.forEach(([k]) => queued.delete(k));
  if (queued.size) flushSoon();
  if (!batch.length || !getToken()) return;
  try {
    const res = await api.get<Record<string, ImageCheck>>(`/uploads/checks?${batch.map(([, src]) => `u=${encodeURIComponent(src)}`).join('&')}`);
    for (const [k, src] of batch) checks.set(k, res[src] ?? null);
    emit();
  } catch {
    /* offline or an older server: try again on the next poll */
  }
}

function ask(src: string) {
  queued.set(keyOf(src), src);
  flushSoon();
}

// re-ask about the photos on screen that are still being checked
window.setInterval(() => {
  for (const [k, w] of watching) if (checks.get(k)?.status === 'pending') ask(w.src);
}, POLL_MS);

export function useImageCheck(src?: string): ImageCheck | undefined {
  const k = isUpload(src) ? keyOf(src) : '';
  useEffect(() => {
    if (!k) return;
    const w = watching.get(k);
    watching.set(k, { src: src!, n: (w?.n ?? 0) + 1 });
    if (!checks.has(k)) ask(src!);
    return () => {
      const cur = watching.get(k);
      if (cur && cur.n > 1) watching.set(k, { ...cur, n: cur.n - 1 });
      else watching.delete(k);
    };
  }, [k, src]);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => (k ? (checks.get(k) ?? undefined) : undefined),
  );
}
