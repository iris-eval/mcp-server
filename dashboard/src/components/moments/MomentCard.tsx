import type { CSSProperties } from 'react';
import { Link } from 'react-router';
import type { DecisionMoment } from '../../api/types';
import { formatCost, formatLatency, formatTimeAgo } from '../../utils/formatters';
import { getSignificanceVisual, getVerdictVisual } from './significance';
import { Tooltip } from '../shared/Tooltip';
import { TT } from '../shared/tooltipText';
import { EstimatedMark } from '../shared/CostDisplay';
import { STATE_TEXT } from '../evals/verdictText';
import { VerdictWords } from '../evals/VerdictWords';

/* Map significance kind → tooltip text. */
const SIG_TOOLTIP: Record<string, string> = {
  'safety-violation': TT.sigSafetyViolation,
  'cost-spike': TT.sigCostSpike,
  'regression-alarm': TT.sigRegressionAlarm,
  'rule-collision': TT.sigRuleCollision,
  'normal-fail': TT.sigNormalFail,
  'normal-pass': TT.sigNormalPass,
  unevaluated: TT.sigUnevaluated,
  'first-failure': TT.sigFirstFailure,
  'novel-pattern': TT.sigNovelPattern,
};

/*
 * Static styling lives in utilities.css (.moment-card block) so the row
 * gets real :hover / :focus-within states. Only the data-driven colors
 * (significance rail + verdict) stay inline — CSS can't know them.
 */

interface Props {
  moment: DecisionMoment;
  /** True when the moment is in preferences.archivedMoments. Renders dimmed + tagged. */
  archived?: boolean;
  /** Selection state (B8.5). Undefined = not selectable; boolean = selectable. */
  selected?: boolean;
  onToggleSelected?: (id: string) => void;
  /** True when this browser has not opened this failure yet. Renders an UNREAD tag. */
  unseen?: boolean;
  /** Fires when the user clicks through to the detail view. */
  onOpen?: (id: string) => void;
}

export function MomentCard({
  moment,
  archived = false,
  selected,
  onToggleSelected,
  unseen = false,
  onOpen,
}: Props) {
  const sig = getSignificanceVisual(moment.significance.kind);
  // The list row only carries the significance kind (veto detail lives on
  // the moment detail); a safety violation is enough to make the chip
  // read SAFETY FAIL instead of the count-based PARTIAL.
  const visual = getVerdictVisual(moment.verdict, { significanceKind: moment.significance.kind });
  // An evaluation that reached no verdict reads as the trace tail reads it (tailVerdict): NOT CHECKED, which is not a pass.
  const verdict = moment.verdict === 'unevaluated' && moment.evalCount > 0 ? { ...visual, label: STATE_TEXT.unknown.label } : visual;
  const outputPreview = moment.output?.slice(0, 140) ?? '';
  const selectable = onToggleSelected !== undefined;

  const cardClass = [
    'iris-card',
    'iris-card--hover',
    'moment-card',
    archived ? 'moment-card--archived' : '',
    selected ? 'moment-card--selected' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={cardClass}
      style={{ '--moment-sig-color': sig.color } as CSSProperties}
      title={moment.significance.reason}
    >
      <div className="moment-card__checkbox-wrap">
        {selectable && (
          <input
            type="checkbox"
            className="moment-card__checkbox"
            checked={Boolean(selected)}
            onChange={() => onToggleSelected!(moment.id)}
            aria-label={`Select moment ${moment.id.slice(0, 12)}`}
          />
        )}
      </div>

      <div className="moment-card__rail">
        <Tooltip content={SIG_TOOLTIP[moment.significance.kind] ?? sig.name}>
          <span
            className="moment-card__glyph"
            style={{ background: sig.color }}
            aria-label={sig.name}
            tabIndex={0}
          >
            {sig.glyph}
          </span>
        </Tooltip>
      </div>

      <Link
        to={`/moments/${moment.id}`}
        className="moment-card__body-link"
        onClick={onOpen ? () => onOpen(moment.id) : undefined}
      >
        <div className="moment-card__header">
          {unseen && <span className="moment-card__tag moment-card__tag--new">UNREAD</span>}
          <span className="moment-card__agent">{moment.agentName}</span>
          <Tooltip content={verdict.tooltip}>
            <span className="moment-card__verdict" style={{ color: verdict.color }} tabIndex={0}>
              {verdict.label}
            </span>
          </Tooltip>
          <span className="moment-card__sig">· {moment.significance.label}</span>
          {archived && <span className="moment-card__tag">archived</span>}
        </div>
        {moment.ruleSnapshot.failed.length > 0 && (
          <div className="moment-card__chips">
            {moment.ruleSnapshot.failed.slice(0, 6).map((name) => (
              <span key={name} className="moment-card__chip">{name}</span>
            ))}
            {moment.ruleSnapshot.failed.length > 6 && (
              <span className="moment-card__chip">+{moment.ruleSnapshot.failed.length - 6}</span>
            )}
          </div>
        )}
        {/* What went wrong and what to change, where the verdict has words for it; the output preview otherwise. */}
        {moment.summary ? (
          <div className="moment-card__words">
            <VerdictWords summary={moment.summary} next={moment.next} compact />
          </div>
        ) : outputPreview && (
          <div className="moment-card__preview" aria-label="Output preview">
            {outputPreview}
            {moment.output && moment.output.length > 140 ? '…' : ''}
          </div>
        )}
      </Link>

      <div className="moment-card__meta iris-num iris-num--right">
        <span>{formatTimeAgo(moment.timestamp)}</span>
        {moment.costUsd != null && (
          <Tooltip content={TT.costPerTrace}>
            <span tabIndex={0}>{formatCost(moment.costUsd)}</span>
          </Tooltip>
        )}
        {moment.costUsd != null && moment.costSource === 'estimated' && (
          <EstimatedMark />
        )}
        {moment.latencyMs != null && (
          <Tooltip content={TT.latencyMs}>
            <span tabIndex={0}>{formatLatency(moment.latencyMs)}</span>
          </Tooltip>
        )}
        <Tooltip content={`${moment.ruleSnapshot.passedCount} of ${moment.ruleSnapshot.totalCount - moment.ruleSnapshot.skipped.length} rules that ran passed.${moment.ruleSnapshot.skipped.length > 0 ? ` ${moment.ruleSnapshot.skipped.length} skipped.` : ''}`}>
          <span tabIndex={0}>
            {moment.ruleSnapshot.passedCount}/
            {moment.ruleSnapshot.totalCount - moment.ruleSnapshot.skipped.length} pass
          </span>
        </Tooltip>
      </div>
    </div>
  );
}
