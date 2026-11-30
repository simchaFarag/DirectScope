/**
 * Automatic check of site photos. When a photo is saved with an update, an exception request, a completed task or in
 * the gallery, it is sent in the background to a vision model (Ollama, huihui-qwen3.5-9b-abliterated) on RunPod
 * serverless, together with its stage and what it documents. The model reports:
 *   defect – something in the work that needs fixing (a crack, damp, a broken tile…)
 *   site   – something on the site that needs sorting out (a lot of mess or debris, a clear safety hazard)
 *   stage  – the photo doesn't show work of the stage it was attached to
 * The findings are kept in ImageCheck and shown next to the photo in the app.
 *
 * Saving never waits: a check takes ~2 minutes, most of it the RunPod worker's cold start and reading the image.
 * Pending checks survive a restart (resumeImageChecks). Off unless RUNPOD_API_KEY and RUNPOD_ENDPOINT_ID are set.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { logger } from '../logger.js';

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 60_000;
/** queue wait + cold start + inference; a job still running after this is cancelled and retried */
const JOB_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 5_000;
/** the image types the model reads (photos from the app are always JPEG) */
const CHECKABLE = /\.(jpe?g|png|webp)$/i;

// The model reasons at length before answering, and the RunPod worker doesn't pass Ollama's `think: false` on. Qwen's
// "/no_think" switch alone isn't reliable; together with the empty <think> block that starts the answer (see ask) it is.
const SYSTEM = '/no_think אתה מפקח בנייה מנוסה. ענה ישירות בעברית, בלי מחשבות ובלי הסברים.';

/**
 * The model describes what it sees and which work it is before judging – a 9B model judges far better that way. A
 * problem is a text field (empty = none): with separate true/false fields it contradicted itself ("site_issue": true,
 * "האתר מסודר").
 */
function prompt(stage: string | null, context: string | null) {
  return `התמונה צולמה באתר שיפוץ${stage ? ` וצורפה לשלב "${stage}"` : ''}${context ? ` (${context})` : ''}. כתוב רק מה שבאמת רואים בתמונה.
החזר JSON בלבד, בסדר הזה:
{"seen": "", "work": "", "defect": "", "site": ""${stage ? ', "stage_match": true' : ''}}
seen = מה רואים בתמונה, עד 15 מילים.
work = איזו עבודה רואים: חפירה, יסודות, שלד, טיח, חשמל, אינסטלציה, איטום, ריצוף, צבע, נגרות, גמר, או "לא שיפוץ".
defect = ליקוי בעבודה שצריך לתקן (סדק, רטיבות או עובש, אריח שבור או עקום, טיח או צבע פגום, נזילה), עד 12 מילים. השאר ריק אם אין ליקוי ברור. עבודה שעדיין בביצוע אינה ליקוי.
site = מה צריך לסדר באתר, רק כשיש הרבה לכלוך או פסולת או סכנה בטיחותית ברורה, עד 12 מילים. השאר ריק אם האתר במצב סביר.${
    stage ? `\nstage_match = false רק אם העבודה שרואים בבירור לא שייכת לשלב "${stage}".` : ''
  } /no_think`;
}

export type Finding = { kind: 'defect' | 'site' | 'stage'; text: string };

const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 300) : '');
/** an empty-ish field: "", "אין", "-", "לא" */
const none = (s: string) => !s || /^(אין|לא|ללא|-|—|none|null)[.!]?$/i.test(s);

/** The model's JSON answer → findings ([] = all is well); null when it can't be read (the check is retried). */
export function parseFindings(raw: string, stage: string | null): Finding[] | null {
  const json = raw.replace(/<think>[\s\S]*?<\/think>/g, '').match(/\{[\s\S]*\}/)?.[0];
  if (!json) return null;
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(json);
  } catch {
    return null;
  }
  const findings: Finding[] = [];
  const defect = clean(a.defect);
  const site = clean(a.site);
  if (!none(defect)) findings.push({ kind: 'defect', text: defect });
  if (!none(site)) findings.push({ kind: 'site', text: site });
  const work = clean(a.work);
  const seen = clean(a.seen);
  // the model sometimes calls a photo "לא שיפוץ" and still says it fits the stage
  if (stage && work.includes('לא שיפוץ')) findings.push({ kind: 'stage', text: `התמונה לא נראית קשורה לעבודות השיפוץ${seen ? ` (${seen})` : ''}` });
  else if (stage && (a.stage_match === false || a.stage_match === 'false'))
    findings.push({ kind: 'stage', text: work && !none(work) ? `נראית עבודת ${work}${seen ? ` (${seen})` : ''}` : seen || 'התמונה לא נראית שייכת לשלב' });
  return findings;
}

const api = (p: string) => `https://api.runpod.ai/v2/${config.RUNPOD_ENDPOINT_ID}${p}`;
const headers = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${config.RUNPOD_API_KEY}` });

/** fetch, tried again up to 3 times when the connection itself fails (a connect timeout to one of RunPod's addresses) */
async function send(url: string, init: RequestInit, tries = 3): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    if (tries <= 1) throw err;
    await new Promise((r) => setTimeout(r, 3_000));
    return send(url, init, tries - 1);
  }
}

async function call(p: string, body?: unknown) {
  const res = await send(api(p), {
    method: body === undefined ? 'GET' : 'POST',
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`RunPod ${p.split('/')[1]} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as {
    id?: string;
    status?: string;
    error?: string;
    output?: unknown;
  };
}

type OllamaOut = { message?: { content?: string; thinking?: string }; done_reason?: string; response?: string };

/** Sends one image (base64) with its prompt and waits for the model's answer text. */
async function ask(imageB64: string, text: string): Promise<string> {
  const job = await call('/run', {
    input: {
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: text, images: [imageB64] },
        // an empty reasoning block as the start of the answer: Qwen then answers right away (~60 tokens instead of ~600)
        { role: 'assistant', content: '<think>\n\n</think>\n\n' },
      ],
      options: { num_predict: 400, temperature: 0.2 },
    },
  });
  if (!job.id) throw new Error(`RunPod run: no job id (${JSON.stringify(job).slice(0, 200)})`);

  const deadline = Date.now() + JOB_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const s = await call(`/status/${job.id}`).catch((err) => {
      logger.warn({ err }, 'RunPod status poll failed');
      return null; // a network blip: keep polling
    });
    if (!s || s.status === 'IN_QUEUE' || s.status === 'IN_PROGRESS') continue;
    if (s.status !== 'COMPLETED') throw new Error(`RunPod job ${s.status}: ${s.error ?? ''}`);
    const out = (Array.isArray(s.output) ? s.output[0] : s.output) as OllamaOut | undefined;
    const content = out?.message?.content ?? out?.response ?? '';
    if (!content.trim()) throw new Error(`RunPod: empty answer (done_reason=${out?.done_reason})`);
    return content;
  }
  await call(`/cancel/${job.id}`, {}).catch(() => {});
  throw new Error('RunPod job timed out');
}

/** One image file on disk → the model's findings (throws when RunPod fails or the answer can't be read). */
export async function checkImageFile(file: string, stage: string | null = null, context: string | null = null): Promise<Finding[]> {
  const answer = await ask((await fs.readFile(file)).toString('base64'), prompt(stage, context));
  const findings = parseFindings(answer, stage);
  if (!findings) throw new Error(`unexpected answer: ${answer.slice(0, 300)}`);
  return findings;
}

const queue: string[] = [];
const queued = new Set<string>();
let active = 0;

function push(p: string) {
  if (queued.has(p)) return;
  queued.add(p);
  queue.push(p);
}

function pump() {
  while (active < config.IMAGE_CHECK_CONCURRENCY && queue.length) {
    const p = queue.shift()!;
    active++;
    run(p).finally(() => {
      active--;
      queued.delete(p);
      pump();
    });
  }
}

/** /uploads/2026-11/ab12.jpg → the file on disk (null if the path would leave the upload folder) */
function fileOf(p: string) {
  const file = path.resolve(config.uploadDir, p.replace(/^\/uploads\//, ''));
  return file.startsWith(config.uploadDir + path.sep) ? file : null;
}

async function run(p: string) {
  const row = await prisma.imageCheck.update({ where: { path: p }, data: { attempts: { increment: 1 } } }).catch(() => null);
  if (!row) return; // the row is gone
  try {
    const file = fileOf(p);
    if (!file) throw Object.assign(new Error('bad path'), { code: 'ENOENT' });
    const findings = await checkImageFile(file, row.stage, row.context);
    await prisma.imageCheck.update({ where: { path: p }, data: { status: 'done', findings } });
    logger.info({ path: p, stage: row.stage, findings }, 'Image checked');
  } catch (err) {
    const gone = (err as NodeJS.ErrnoException).code === 'ENOENT';
    logger.warn({ err, path: p, attempt: row.attempts }, 'Image check failed');
    if (!gone && row.attempts < MAX_ATTEMPTS) {
      setTimeout(() => {
        push(p);
        pump();
      }, RETRY_DELAY_MS).unref();
    } else {
      await prisma.imageCheck.update({ where: { path: p }, data: { status: 'failed' } }).catch(() => {});
    }
  }
}

/**
 * Queues a check of photos that were just saved (bare /uploads/… paths), with the stage they belong to and what they
 * document. A photo is checked once: saving it again (an update's photos also go to the gallery) changes nothing.
 * Never throws – a photo that can't be queued just stays unchecked.
 */
export async function checkPhotos(paths: string[], o: { stageId?: string | null; context?: string } = {}) {
  const files = paths.filter((p) => p.startsWith('/uploads/') && CHECKABLE.test(p));
  if (!config.imageCheckEnabled || !files.length) return;
  try {
    const stage = o.stageId ? (await prisma.stage.findUnique({ where: { id: o.stageId }, select: { name: true } }))?.name : null;
    const { count } = await prisma.imageCheck.createMany({
      data: files.map((p) => ({ path: p, stage: stage ?? null, context: o.context?.slice(0, 300) ?? null })),
      skipDuplicates: true,
    });
    if (!count) return;
    const fresh = await prisma.imageCheck.findMany({ where: { path: { in: files }, status: 'pending', attempts: 0 }, select: { path: true } });
    fresh.forEach((r) => push(r.path));
    pump();
  } catch (err) {
    logger.error({ err }, 'Could not queue image checks');
  }
}

/** At startup: picks up the checks that were still pending when the server stopped. */
export async function resumeImageChecks() {
  if (!config.imageCheckEnabled) return;
  const rows = await prisma.imageCheck.findMany({ where: { status: 'pending' }, select: { path: true } });
  rows.forEach((r) => push(r.path));
  pump();
  if (rows.length) logger.info(`Resumed ${rows.length} pending image checks`);
}

export const getImageChecks = (paths: string[]) =>
  prisma.imageCheck.findMany({ where: { path: { in: paths } }, select: { path: true, status: true, findings: true } });
