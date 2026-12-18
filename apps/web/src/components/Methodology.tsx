import type { MethodologyResponse } from "@quotanerf/shared";

export function Methodology({ quorum }: { quorum: MethodologyResponse["quorum"] }) {
  return (
    <dl className="space-y-4 text-[13px] leading-[18px]">
      <div>
        <dt className="font-medium">Token allowance</dt>
        <dd>
          If 10,000 tokens use 5% of the limit, a full quota covers about 200,000
          tokens of the same mix.
        </dd>
      </div>
      <div>
        <dt className="font-medium">Dollar value</dt>
        <dd>
          QuotaNerf checks API prices daily. Both periods use the same rate so
          price changes can’t look like cuts.
        </dd>
      </div>
      <div>
        <dt className="font-medium">Comparisons</dt>
        <dd>Each installation is compared with its own history for the same model, plan, effort and reset period. QuotaNerf compares</dd>
        <dd>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            <li>the last 6 hours with the same hours yesterday</li>
            <li>the last 6 hours with the previous 7 days</li>
          </ul>
        </dd>
        <dd className="mt-1">When fewer than 10 installations reported in the last 6 hours, both use the last 24 hours instead. Each point on the history chart covers at least 5 installations, reaching back up to 24 hours.</dd>
      </div>
      <div>
        <dt className="font-medium">Report quality</dt>
        <dd>Each installation gets one vote per hour. Duplicate and coordinated reports are filtered out.</dd>
      </div>
      <div>
        <dt className="font-medium">Confirmed cuts</dt>
        <dd>
          A drop of {Math.abs(quorum.shift_threshold_pct)}% or more is confirmed when at least {quorum.community_min_contributors} independent installations show a matching drop and the two 95% confidence intervals don’t overlap.
        </dd>
      </div>
    </dl>
  );
}
