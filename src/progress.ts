// Zero-dependency terminal progress bar. Redraws in place on a TTY;
// falls back to a plain status line every few seconds when piped to a file.
const out = process.stderr;
const isTTY = !!out.isTTY;

const fmtTime = (s: number) => {
  if (!isFinite(s) || s < 0) return "--:--";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(sec).padStart(2, "0")}`;
};
export const fmtBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${(n / 1e3).toFixed(0)} KB`;

export interface BarOpts {
  label: string;
  total: number;
  /** Optional: when given, speed/ETA are computed from bytes rather than items. */
  totalBytes?: number;
}

export class Bar {
  private done = 0;
  private bytes = 0;
  private start = Date.now();
  private lastDraw = 0;
  private lastLog = 0;
  private detail = "";

  constructor(private o: BarOpts) {
    this.draw(true);
  }

  tick(n = 1, bytes = 0, detail?: string) {
    this.done += n;
    this.bytes += bytes;
    if (detail !== undefined) this.detail = detail;
    this.draw();
  }

  /** Print a line above the bar without corrupting it. */
  log(msg: string) {
    if (isTTY) out.write("\r\x1b[2K" + msg + "\n");
    else out.write(msg + "\n");
    this.draw(true);
  }

  finish(msg?: string) {
    this.draw(true);
    if (isTTY) out.write("\n");
    if (msg) out.write(msg + "\n");
  }

  private line(): string {
    const { total, totalBytes, label } = this.o;
    const elapsed = (Date.now() - this.start) / 1000;
    const frac = totalBytes ? this.bytes / totalBytes : total ? this.done / total : 0;
    const pct = Math.min(100, frac * 100);
    const eta = frac > 0 ? elapsed / frac - elapsed : NaN;
    const rate = totalBytes
      ? `${fmtBytes(this.bytes / Math.max(elapsed, 0.001))}/s`
      : `${(this.done / Math.max(elapsed, 0.001)).toFixed(1)}/s`;
    const cols = out.columns ?? 100;
    const stats = ` ${pct.toFixed(0).padStart(3)}%  ${this.done}/${total}  ${rate}  ${fmtTime(elapsed)} elapsed  ${fmtTime(eta)} left`;
    const width = Math.max(10, Math.min(40, cols - label.length - stats.length - 4));
    const filled = Math.round((pct / 100) * width);
    let s = `${label} [${"█".repeat(filled)}${"░".repeat(width - filled)}]${stats}`;
    if (this.detail) {
      const room = cols - s.length - 3;
      if (room > 10) s += "  " + (this.detail.length > room ? "…" + this.detail.slice(-room + 1) : this.detail);
    }
    return s;
  }

  private draw(force = false) {
    const now = Date.now();
    if (isTTY) {
      if (!force && now - this.lastDraw < 100) return;
      this.lastDraw = now;
      out.write("\r\x1b[2K" + this.line());
    } else if (force || now - this.lastLog > 5000) {
      this.lastLog = now;
      out.write(this.line() + "\n");
    }
  }
}

/** Indeterminate spinner for phases where the total isn't known yet. */
export class Spinner {
  private i = 0;
  private timer?: NodeJS.Timeout;
  private text = "";
  constructor(private label: string) {
    if (isTTY) this.timer = setInterval(() => this.render(), 100);
    else out.write(label + "...\n");
  }
  update(text: string) {
    this.text = text;
  }
  private render() {
    const f = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[this.i++ % 10];
    const cols = out.columns ?? 100;
    out.write("\r\x1b[2K" + `${f} ${this.label} ${this.text}`.slice(0, cols - 1));
  }
  stop(msg?: string) {
    if (this.timer) clearInterval(this.timer);
    if (isTTY) out.write("\r\x1b[2K");
    if (msg) out.write(msg + "\n");
  }
}
