'use client';

import type { CallSamples } from './detect';
import type { Roi, TimelineEvent } from './probe';

/** One test call, as saved in the browser and downloaded for analysis. */
export interface CallLog {
  id: string;
  /** The agent's LLM at call start, e.g. claude-haiku-5-5. */
  config: string;
  agentId?: string;
  runwaySessionId?: string;
  startedAtIso: string;
  /** performance.now() when Start was clicked; every other time is on the same clock. */
  clickedAt: number;
  endedAt?: number;
  endReason?: string;
  server?: unknown;
  roi: Roi;
  userAgent: string;
  headphones: boolean;
  events: TimelineEvent[];
  transcripts: Array<{ t: number; who: string; text: string }>;
  samples?: CallSamples;
  /** Daniel's own read after the call. */
  rating?: { character?: number; reasoning?: number; listening?: number; notes?: string };
}

const DB = 'alan-smoke';
const STORE = 'calls';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCall(log: CallLog): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(log);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function allCalls(): Promise<CallLog[]> {
  const db = await open();
  const rows = await new Promise<CallLog[]>((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result as CallLog[]);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return rows.sort((a, b) => a.startedAtIso.localeCompare(b.startedAtIso));
}

export async function deleteCall(id: string): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export function downloadJson(name: string, data: unknown) {
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
