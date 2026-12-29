import pgm from 'pg';
/**
 * A pool of `pg` that answers from memory: with `state.replay` unset it asks the database and keeps the answer, with it set it
 * gives rows made anew of those it kept.
 */
// @implements BENCH-3
export function replayPool(pg: typeof pgm = pgm): any {
  return class ReplayPool extends (pg.Pool as any) {
    static state = { replay: false };
    memo = new Map<string, any>();
    async run(real: any, a: any, b: any): Promise<any> {
      const text = typeof a === 'string' ? a : a.text;
      const key = typeof a === 'string' ? text : a.rowMode ? `${a.rowMode}:${text}` : text;
      const m = this.memo.get(key);
      if (ReplayPool.state.replay) {
        if (m === undefined) throw new Error(`no answer is kept for: ${text.slice(0, 200)}`);
        const n = m.rows.length, rows = new Array(n);
        if (m.array) for (let i = 0; i < n; i++) rows[i] = m.rows[i].slice();
        else for (let i = 0; i < n; i++) rows[i] = { ...m.rows[i] };
        return { command: m.command, rowCount: m.rowCount, fields: m.fields, rows };
      }
      const r = await real(a, b);
      this.memo.set(key, { command: r.command, rowCount: r.rowCount, fields: r.fields, rows: r.rows, array: Array.isArray(r.rows?.[0]) });
      return r;
    }
    query(a: any, b?: any, cb?: any): any {
      if (typeof b === 'function') { cb = b; b = undefined; }
      const p = this.run((x: any, y: any) => super.query(x, y), a, b);
      return cb ? void p.then((r) => cb(null, r), cb) : p;
    }
    connect(cb?: any): any {
      const wrap = (c: any) => {
        const self = this;
        const w: any = c === null ? { on() { return w; }, once() { return w; }, off() { return w; }, removeListener() { return w; }, removeAllListeners() { return w; }, listenerCount: () => 0, release() {} }
          : { on: (...x: any[]) => (c.on(...x), w), once: (...x: any[]) => (c.once(...x), w), off: (...x: any[]) => (c.off(...x), w), removeListener: (...x: any[]) => (c.removeListener(...x), w), removeAllListeners: (...x: any[]) => (c.removeAllListeners(...x), w), listenerCount: (e: any) => c.listenerCount(e), release: (e: any) => c.release(e) };
        w.query = (a: any, b?: any, k?: any) => { if (typeof b === 'function') { k = b; b = undefined; } const p = self.run((x: any, y: any) => c.query(x, y), a, b); return k ? void p.then((r: any) => k(null, r), k) : p; };
        w.connection = {}; return w;
      };
      const p = ReplayPool.state.replay ? Promise.resolve(wrap(null)) : (super.connect() as Promise<any>).then(wrap);
      return cb ? void p.then((c: any) => cb(null, c, c.release), cb) : p;
    }
  };
}
