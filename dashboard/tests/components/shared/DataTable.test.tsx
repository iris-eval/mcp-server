import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import { DataTable, type Column } from '../../../src/components/shared/DataTable';

interface Row {
  id: string;
  name: string;
}

const columns: Column<Row>[] = [
  { key: 'id', header: 'ID', render: (r) => r.id },
  { key: 'name', header: 'Name', render: (r) => r.name },
];

describe('DataTable', () => {
  it('renders headers and row data', () => {
    const rows: Row[] = [
      { id: 't1', name: 'Alice' },
      { id: 't2', name: 'Bob' },
    ];
    render(<DataTable columns={columns} data={rows} />);
    expect(screen.getByText('ID')).toBeInTheDocument();
    expect(screen.getByText('Name')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();
  });

  it('a clickable row opens by a click anywhere, and by a named button in its first cell — never by a row that is itself a button', async () => {
    const opened: string[] = [];
    const withControl: Column<Row>[] = [...columns, { key: 'copy', header: 'Copy', render: (r) => <button type="button">Copy {r.id}</button> }];
    const { container } = render(
      <DataTable columns={withControl} data={[{ id: 't1', name: 'Alice' }]} onRowClick={(r) => opened.push(r.id)} rowActionLabel={(r) => `Open ${r.id}`} />,
    );
    expect(container.querySelector('tr[role="button"]')).toBeNull();
    fireEvent.click(screen.getByText('Alice'));
    fireEvent.click(screen.getByRole('button', { name: 'Open t1' }));
    expect(opened).toEqual(['t1', 't1']);
    // The control inside the row stays its own control: reachable, and not nested in another.
    expect(screen.getByRole('button', { name: 'Copy t1' })).toBeInTheDocument();
    expect((await axe(container)).violations).toEqual([]);
  });

  it('renders empty message when data is empty', () => {
    render(<DataTable columns={columns} data={[]} emptyMessage="No rows" />);
    expect(screen.getByText('No rows')).toBeInTheDocument();
  });

  describe('a table wider than its box', () => {
    const rows: Row[] = [{ id: 't1', name: 'Alice' }];

    /** jsdom lays nothing out: give the scroll box a width and what it holds a wider one. */
    function sizeTheBox(scrollWidth: number, clientWidth: number): () => void {
      const box = (el: Element) => el instanceof HTMLElement && el.hasAttribute('data-table-scroll');
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
        configurable: true,
        get(this: HTMLElement) {
          return box(this) ? scrollWidth : 0;
        },
      });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get(this: HTMLElement) {
          return box(this) ? clientWidth : 0;
        },
      });
      return () => {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth;
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      };
    }

    it('scrolls sideways in its own box, and the box is no tab stop while the table fits', () => {
      const restore = sizeTheBox(497, 497);
      try {
        render(<DataTable columns={columns} data={rows} />);
        const box = screen.getByRole('table').parentElement as HTMLElement;
        expect(box.hasAttribute('data-table-scroll')).toBe(true);
        expect(box.style.overflowX).toBe('auto');
        expect(box.hasAttribute('tabindex')).toBe(false);
      } finally {
        restore();
      }
    });

    it('is a tab stop while the table is wider than it, so the arrow keys can scroll it', async () => {
      // The comparison's per-rule table at 768 px with the sidebar open: 885 px in a 497 px pane.
      const restore = sizeTheBox(885, 497);
      try {
        const { container } = render(<DataTable columns={columns} data={rows} />);
        const box = screen.getByRole('table').parentElement as HTMLElement;
        expect(box.getAttribute('tabindex')).toBe('0');
        expect((await axe(container)).violations).toEqual([]);
      } finally {
        restore();
      }
    });
  });
});
