import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

// Talks to the local Manga Tracker server this page was loaded from.
const listeners = new Set<(s: unknown) => void>();
const linkListeners = new Set<(up: boolean) => void>();
let events: EventSource | undefined;

type Lib = { series?: { id: string }[] } & Record<string, unknown>;
const seriesJson = new WeakMap<object, string>();
const jsonOf = (s: object) => {
  let j = seriesJson.get(s);
  if (j === undefined) seriesJson.set(s, (j = JSON.stringify(s)));
  return j;
};
/**
 * A new full state reuses the previous state's object for every series that hasn't changed, so the page
 * only redraws the cards that did. (Every update would otherwise redraw all of them.)
 */
function keepUnchanged(prev: Record<string, unknown> | undefined, next: Record<string, unknown>) {
  const before = (prev?.library as Lib | undefined)?.series;
  const lib = next.library as Lib | undefined;
  if (!before || !lib?.series) return next;
  const old = new Map(before.map((s) => [s.id, s]));
  let same = before.length === lib.series.length;
  const series = lib.series.map((s, i) => {
    const o = old.get(s.id);
    const keep = o && jsonOf(o) === jsonOf(s) ? o : s;
    if (keep !== before[i]) same = false;
    return keep;
  });
  return { ...next, library: { ...lib, series: same ? before : series } };
}
window.api = {
  async call(name, ...args) {
    if (name === 'openExternal') {
      if (/^https?:\/\//i.test(String(args[0]))) window.open(String(args[0]), '_blank', 'noopener');
      return;
    }
    const res = await fetch('/api/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, args }),
    });
    const out = await res.json();
    if (!out.ok) throw new Error(out.error);
    if (name === 'exportCsv') {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([out.result], { type: 'text/csv' }));
      a.download = 'manga-library.csv';
      a.click();
      URL.revokeObjectURL(a.href);
      return;
    }
    return out.result;
  },
  onLink(cb) {
    linkListeners.add(cb);
  },
  onState(cb) {
    listeners.add(cb as (s: unknown) => void);
    if (!events) {
      events = new EventSource('/api/events');
      // Most updates only say what is running in the background; those come as a small patch on the last full state.
      let last: Record<string, unknown> | undefined;
      events.onmessage = (e) => {
        const msg = JSON.parse(e.data) as Record<string, unknown>;
        if (msg.__status) {
          if (!last) return;
          const { __status: _s, ...status } = msg;
          last = { ...last, busy: undefined, background: undefined, error: undefined, ...status };
        } else last = keepUnchanged(last, msg);
        listeners.forEach((l) => l(last));
      };
      // The browser keeps retrying by itself; these only say whether the tracker is answering.
      events.onerror = () => linkListeners.forEach((l) => l(false));
      events.onopen = () => linkListeners.forEach((l) => l(true));
    }
  },
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
