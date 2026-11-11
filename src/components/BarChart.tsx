export interface Bar { label: string; value: number; muted?: boolean }

/** Small dependency-free bar chart. Muted bars mark periods whose zero/low sales may be caused by a stock-out. */
export function BarChart({ data, unit = 'packets', height = 180 }: { data: Bar[]; unit?: string; height?: number }) {
  const W = 640, padL = 34, padB = 22, padT = 8, H = height;
  const max = Math.max(1, ...data.map((d) => d.value));
  const step = (W - padL) / Math.max(data.length, 1);
  const bw = Math.max(Math.min(step * 0.7, 28), 1.5);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / max);
  const every = Math.max(Math.ceil(data.length / 6), 1);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Bar chart of ${unit}: ${data.length} periods, highest ${max}`} style={{ width: '100%', height: 'auto' }}>
      <line x1={padL} y1={y(0)} x2={W} y2={y(0)} stroke="currentColor" opacity=".25" />
      <text x={0} y={y(max) + 4} fontSize="11" fill="currentColor" opacity=".7">{max}</text>
      <text x={0} y={y(0)} fontSize="11" fill="currentColor" opacity=".7">0</text>
      {data.map((d, i) => {
        const x = padL + i * step + (step - bw) / 2;
        return (
          <g key={d.label + i}>
            <rect x={x} y={y(d.value)} width={bw} height={Math.max(y(0) - y(d.value), d.value > 0 ? 1 : 0)} rx="2"
              fill={d.muted ? 'none' : 'var(--brand)'} stroke={d.muted ? 'var(--warn)' : 'none'} strokeDasharray={d.muted ? '3 2' : undefined}>
              <title>{`${d.label}: ${d.value} ${unit}${d.muted ? ' (possibly limited by stock-out)' : ''}`}</title>
            </rect>
            {d.muted && d.value === 0 && <rect x={x} y={y(0) - 4} width={bw} height="4" fill="var(--warn)" opacity=".7" />}
            {i % every === 0 && <text x={x + bw / 2} y={H - 6} fontSize="10" textAnchor="middle" fill="currentColor" opacity=".7">{d.label.slice(5) || d.label}</text>}
          </g>
        );
      })}
    </svg>
  );
}
