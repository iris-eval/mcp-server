import Link from "next/link";
import { PROOF } from "@/lib/claims";

/** How long one evaluation takes: the proof's own measurement, with how it was made. */
export function MeasuredTime(): React.ReactElement | null {
  const latency = PROOF?.latency;
  if (!latency) return null;
  return (
    <div className="mt-4 rounded-xl border border-border-subtle bg-bg-surface p-5 text-center">
      <div className="text-[11px] font-bold uppercase tracking-wider text-text-accent">
        Iris
      </div>
      <div className="mt-2 font-mono text-3xl font-bold tabular-nums text-text-accent">
        {latency.p50Ms.toFixed(2)}
        <span className="text-lg text-text-muted"> ms</span>
      </div>
      <div className="mt-1 text-[12px] text-text-muted">
        Median time for one evaluation, over{" "}
        {latency.n.toLocaleString("en-US")} test cases on one machine.{" "}
        <Link href="/proof" className="text-text-accent hover:underline">
          How it was measured
        </Link>
      </div>
    </div>
  );
}
