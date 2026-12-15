import { SLAB_DARK, SLAB_LIGHT, WORDMARK, WORDMARK_WIDTH } from "./brand";

/** The Kinetic mark (two slabs forming a K), optionally with the wordmark. Colours come from CSS variables. */
export function Logo({ word = true, className }: { word?: boolean; className?: string }) {
  const w = word ? WORDMARK_WIDTH : 88;
  return (
    <svg viewBox={`-2 -2 ${w + 4} 76`} className={className ?? "logo"} role="img" aria-label="Kinetic">
      <defs>
        <linearGradient id="kd" x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0" className="k-d1" />
          <stop offset="1" className="k-d2" />
        </linearGradient>
        <linearGradient id="kl" x1="0" y1="0" x2="0.6" y2="1">
          <stop offset="0" className="k-l1" />
          <stop offset="1" className="k-l2" />
        </linearGradient>
      </defs>
      <path d={SLAB_LIGHT} fill="url(#kl)" />
      <path d={SLAB_DARK} fill="url(#kd)" />
      {word && <path d={WORDMARK} className="k-ink" />}
    </svg>
  );
}
