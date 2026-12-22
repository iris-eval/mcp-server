import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

export interface Column<T> {
  key: string;
  header: string;
  render: (item: T) => ReactNode;
  sortable?: boolean;
  width?: string;
}

const styles = {
  /** The table scrolls sideways inside its own box, so a narrow window moves the table and not the page around it. */
  scroll: {
    overflowX: 'auto',
    maxWidth: '100%',
  } as const,
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: 'var(--font-size-sm)',
  } as const,
  th: {
    textAlign: 'left',
    padding: 'var(--space-3) var(--space-4)',
    borderBottom: '1px solid var(--border-color)',
    color: 'var(--text-muted)',
    fontWeight: 500,
    fontSize: 'var(--font-size-xs)',
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
  } as const,
  td: {
    padding: 'var(--space-3) var(--space-4)',
    borderBottom: '1px solid var(--border-color)',
    color: 'var(--text-primary)',
  } as const,
  tr: {
    transition: 'var(--transition-fast)',
  } as const,
  empty: {
    padding: 'var(--space-10)',
    textAlign: 'center',
    color: 'var(--text-muted)',
  } as const,
  rowAction: {
    appearance: 'none',
    background: 'none',
    border: 0,
    padding: 0,
    margin: 0,
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  } as const,
};

/*
 * A clickable row. The whole row answers a click, and the keyboard reaches
 * it through a real button in its first cell, named by rowActionLabel. The
 * row itself used to be role="button": a button's content is presentational
 * to assistive technology, so a control inside a row — a copy-id button —
 * was unreachable, and axe reports it as nested-interactive (serious).
 */

/**
 * Whether the box is narrower than what it holds. While it is, the box is a
 * tab stop, so a keyboard reader can scroll it with the arrow keys.
 */
function useOverflowsX(ref: RefObject<HTMLElement | null>, ...deps: unknown[]): boolean {
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setOverflows(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-measure when what the box holds changes
  }, [ref, ...deps]);
  return overflows;
}

export function DataTable<T>({
  columns,
  data,
  onRowClick,
  rowActionLabel,
  emptyMessage = 'No data',
}: {
  columns: Column<T>[];
  data: T[];
  onRowClick?: (item: T) => void;
  /** The accessible name of a row's open button, e.g. "Open trace 3f2a (support-bot)". Defaults to the first cell's text. */
  rowActionLabel?: (item: T) => string;
  emptyMessage?: string;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const overflows = useOverflowsX(boxRef, data, columns);

  if (data.length === 0) {
    return <div style={styles.empty as React.CSSProperties}>{emptyMessage}</div>;
  }

  return (
    <div ref={boxRef} style={styles.scroll} data-table-scroll="" tabIndex={overflows ? 0 : undefined}>
      <table style={styles.table}>
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} style={{ ...styles.th, width: col.width }}>
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((item, i) => (
            <tr
              key={i}
              style={{ ...styles.tr, cursor: onRowClick ? 'pointer' : 'default' }}
              onClick={() => onRowClick?.(item)}
              onMouseOver={(e) => {
                (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)';
              }}
              onMouseOut={(e) => {
                (e.currentTarget as HTMLElement).style.background = 'transparent';
              }}
            >
              {columns.map((col, ci) => (
                <td key={col.key} style={styles.td}>
                  {onRowClick && ci === 0 ? (
                    <button
                      type="button"
                      style={styles.rowAction}
                      aria-label={rowActionLabel?.(item)}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRowClick(item);
                      }}
                    >
                      {col.render(item)}
                    </button>
                  ) : (
                    col.render(item)
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
