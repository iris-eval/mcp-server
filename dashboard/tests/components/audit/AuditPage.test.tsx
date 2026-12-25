/*
 * The audit page says what its file is and no more.
 *
 * It called the record immutable. It is a plain file that whoever can write
 * to it can edit, and nothing in Iris detects that. It also named one fixed
 * path, which is wrong under IRIS_HOME and in the demo.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { axe } from 'jest-axe';

const useAuditLogMock = vi.fn();
vi.mock('../../../src/api/hooks', () => ({ useAuditLog: (...args: unknown[]) => useAuditLogMock(...args) }));

import { AuditPage, auditCount, entryDetails } from '../../../src/components/audit/AuditPage';
import { RecentAuditRow } from '../../../src/components/dashboard/RecentAuditRow';
import { resolveRouteMeta } from '../../../src/components/layout/routeTitles';

const query = (data: unknown) => ({ data, loading: false, error: null, refetch: vi.fn(), rateLimitedUntil: null });
const entry = { ts: '2026-09-01T12:00:00Z', action: 'trace.delete', user: 'local', traceId: 't-1' };

describe('AuditPage', () => {
  it('names the file the server read, and says the file can be edited and who would notice', () => {
    useAuditLogMock.mockReturnValue(query({ entries: [entry], total: 1, limit: 500, offset: 0, displayPath: '~/.iris/demo-audit.log' }));
    const { container } = render(<MemoryRouter><AuditPage /></MemoryRouter>);
    const text = container.textContent!;
    expect(text).toContain('~/.iris/demo-audit.log');
    expect(text).toContain('anyone who can write to it can edit it, and Iris does not detect that');
    expect(text).toContain('every trace deleted with delete_trace');
    expect(text).not.toMatch(/immutable/i);
  });

  it('no audit surface promises more: the empty page, the route title, the recent row', () => {
    useAuditLogMock.mockReturnValue(query({ entries: [], total: 0, limit: 500, offset: 0, displayPath: '$IRIS_HOME/audit.log' }));
    const { container } = render(<MemoryRouter><AuditPage /><RecentAuditRow /></MemoryRouter>);
    expect(container.textContent).not.toMatch(/immutable/i);
    expect(container.textContent).not.toContain('~/.iris/audit.log');
    expect(resolveRouteMeta('/audit')?.subtitle).not.toMatch(/immutable/i);
  });

  it('lists a change recorded and not made as not made, with why, on the page and in the recent row', () => {
    const notMade = { ts: '2026-09-02T12:00:00Z', action: 'rule.deploy', user: 'local', ruleId: 'rule-a', ruleName: 'a', details: { severity: 'high' }, notMade: { ts: '2026-09-02T12:00:01Z', reason: 'the rules file could not be written (ENOSPC)' } };
    useAuditLogMock.mockReturnValue(query({ entries: [notMade, entry], total: 2, limit: 500, offset: 0, displayPath: '~/.iris/audit.log' }));
    const { container } = render(<MemoryRouter><AuditPage /><RecentAuditRow /></MemoryRouter>);
    const pills = [...container.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('span')].filter((span) => span.textContent === 'not made').length);
    expect(pills).toEqual([1, 0]);
    const rows = [...container.querySelectorAll('tbody tr')].map((r) => r.textContent);
    expect(rows[0]).toContain('not made: the rules file could not be written (ENOSPC) (recorded 2026-09-02T12:00:01Z) · severity=high');
    expect(rows[1]).not.toContain('not made');
    expect(container.textContent).toContain('deploy not made');
  });

  it('says first, in an entry\'s details, that its change was not made', () => {
    expect(entryDetails({ details: { severity: 'high' } })).toBe('severity=high');
    expect(entryDetails({ notMade: { ts: 't', reason: 'r' } })).toBe('not made: r (recorded t)');
    expect(entryDetails({ details: { severity: 'high' }, notMade: { ts: 't', reason: 'r' } })).toBe('not made: r (recorded t) · severity=high');
  });

  it('counts the log, not the page of it', () => {
    expect(auditCount(1, 1)).toBe('1 entry');
    expect(auditCount(12, 12)).toBe('12 entries');
    expect(auditCount(500, 1204)).toBe('newest 500 of 1,204 entries');
  });

  it('has no axe violations', async () => {
    useAuditLogMock.mockReturnValue(query({ entries: [entry], total: 1, limit: 500, offset: 0, displayPath: '~/.iris/audit.log' }));
    const { container } = render(<MemoryRouter><AuditPage /></MemoryRouter>);
    expect((await axe(container)).violations).toEqual([]);
  });
});
