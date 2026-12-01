import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/preact';
import { DeviceScanRow, DuplicateRow, UploadRow } from '../../src/ui/inbox/UploadRows.js';
import { makeDoc } from '../documents/fixtures.js';
import { UploadQueue, MAX_UPLOAD_BYTES } from '../../src/uploads/queue.js';
import type { UploadItem } from '../../src/uploads/types.js';
import type { Scan } from '../../src/scanner/types.js';

const item = (over: Partial<UploadItem> = {}): UploadItem => ({
  id: 'u1', name: 'northwind-bill.pdf', size: 3, blob: new Blob(['abc']), source: 'picker', scanId: null,
  createdAt: 1, attempts: 0, state: 'queued', error: null, nextAttemptAt: 0, ...over,
});
/** Never started, so it sends nothing; the rows only read it. */
const idle = () => new UploadQueue({ send: () => new Promise(() => {}) });
const scan: Scan = { id: 's1', status: 'completed', pageCount: 2, createdAt: 1, updatedAt: 1, thumbnailKey: null };

describe('UploadRow', () => {
  it('says a file is waiting, or retrying after a failure', async () => {
    const queue = idle();
    const { rerender } = render(<ul><UploadRow item={item()} queue={queue} /></ul>);
    expect(screen.getByText('Waiting to upload')).toBeInTheDocument();
    rerender(<ul><UploadRow item={item({ attempts: 1 })} queue={queue} /></ul>);
    await waitFor(() => expect(screen.getByText('Retrying soon')).toBeInTheDocument());
  });

  it('shows a refusal with Retry and Remove, each described by the file name', async () => {
    const queue = idle();
    const retry = vi.spyOn(queue, 'retry').mockResolvedValue();
    const remove = vi.spyOn(queue, 'remove').mockResolvedValue(true);
    render(<ul><UploadRow item={item({ state: 'failed', error: 'The file is empty.' })} queue={queue} /></ul>);
    expect(screen.getByText('The file is empty.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveAccessibleDescription('northwind-bill.pdf');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('u1'));
    expect(retry).toHaveBeenCalledWith('u1');
  });

  it('announces its state but not every percentage, and labels its progress bar with the file name', async () => {
    const queue = idle();
    vi.spyOn(queue, 'isSending').mockReturnValue(true);
    vi.spyOn(queue, 'progressOf').mockReturnValue(0.25);
    render(<ul><UploadRow item={item()} queue={queue} /></ul>);
    expect(screen.getByRole('status')).toHaveTextContent(/^Uploading…$/);
    expect(screen.getByText('25%')).toBeInTheDocument(); // shown, outside the live region
    await waitFor(() => expect(screen.getByRole('progressbar', { name: 'northwind-bill.pdf' })).toBeInTheDocument());
    expect((screen.getByRole('progressbar') as HTMLProgressElement).value).toBe(0.25);
  });

  it('logs only the name of an error from Retry or Remove', async () => {
    const queue = idle();
    vi.spyOn(queue, 'retry').mockRejectedValue(new Error('northwind storage'));
    vi.spyOn(queue, 'remove').mockRejectedValue(new TypeError('northwind storage'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<ul><UploadRow item={item({ state: 'failed', error: 'The file is empty.' })} queue={queue} /></ul>);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
      await waitFor(() => expect(logged).toHaveBeenCalledWith('could not remove the upload', 'TypeError'));
      expect(logged).toHaveBeenCalledWith('could not retry the upload', 'Error');
      expect(JSON.stringify(logged.mock.calls)).not.toContain('northwind');
    } finally {
      logged.mockRestore();
    }
  });

  it('offers no Retry for a file over the limit', async () => {
    render(<ul><UploadRow item={item({ state: 'failed', error: 'Too large to upload (the limit is 50 MB).', size: MAX_UPLOAD_BYTES + 1 })} queue={idle()} /></ul>);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument());
  });
});

describe('row state dots', () => {
  it.each([
    ['failed upload', () => <UploadRow item={item({ state: 'failed', error: 'x' })} queue={idle()} />, 'bad'],
    ['waiting upload', () => <UploadRow item={item()} queue={idle()} />, 'work'],
    ['device scan', () => <DeviceScanRow scan={scan} onSend={vi.fn()} onDelete={vi.fn()} />, 'idle'],
  ] as const)('marks a %s, hidden from assistive tech', (_, row, kind) => {
    const { container } = render(<ul>{row()}</ul>);
    const dot = container.querySelector(`.state-dot--${kind}`);
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('DeviceScanRow', () => {
  it('says when sending failed, and can be tried again', async () => {
    const onSend = vi.fn().mockRejectedValue(new Error('no pages'));
    render(<ul><DeviceScanRow scan={scan} onSend={onSend} onDelete={vi.fn()} /></ul>);
    expect(screen.getByText('Scan · 2 pages')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send to inbox' }));
    expect(await screen.findByText('Could not send this scan. Try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to inbox' })).toBeEnabled();
  });

  it('describes its buttons by the date too, so two scans of the same length can be told apart', async () => {
    render(<ul><DeviceScanRow scan={scan} onSend={vi.fn()} onDelete={vi.fn()} /></ul>);
    const when = new Date(scan.updatedAt).toLocaleString();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send to inbox' })).toHaveAccessibleDescription(`Scan · 2 pages ${when}`));
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveAccessibleDescription(`Scan · 2 pages ${when}`);
  });

  it('asks before deleting', async () => {
    const nativeConfirm = window.confirm;
    window.confirm = vi.fn().mockReturnValue(false);
    try {
      const onDelete = vi.fn();
      render(<ul><DeviceScanRow scan={scan} onSend={vi.fn()} onDelete={onDelete} /></ul>);
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(window.confirm).toHaveBeenCalledWith('Delete this scan from this device?'));
      expect(onDelete).not.toHaveBeenCalled();
    } finally {
      window.confirm = nativeConfirm;
    }
  });
});

describe('DuplicateRow', () => {
  const notice = { id: 'u1', name: 'northwind-bill.pdf', documentId: 'doc-1' };

  it('says where a filed copy went, links to it in Drive, and dismisses', () => {
    const doc = makeDoc({
      id: 'doc-1',
      state: 'filed',
      updatedAt: '2026-11-16T15:28:34.117Z',
      filed: { name: 'Northwind Energy Bill', folderPath: '/Bills/Energy', driveNodeUid: 'v~1', driveUrl: 'https://drive.proton.me/u/0/s/file/1' },
    });
    const onDismiss = vi.fn();
    render(<ul><DuplicateRow notice={notice} doc={doc} onDismiss={onDismiss} /></ul>);
    const date = new Date('2026-11-16T15:28:34.117Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    expect(screen.getByText(`Already filed as Northwind Energy Bill in /Bills/Energy on ${date}.`)).toBeInTheDocument();
    // The inbox's always-mounted live region announces it: one created with its text often isn't.
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('link', { name: 'Open in Drive' })).toHaveAttribute('href', 'https://drive.proton.me/u/0/s/file/1');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveAccessibleDescription('northwind-bill.pdf');
  });

  it('points to a copy still waiting for review', () => {
    render(<ul><DuplicateRow notice={notice} doc={makeDoc({ id: 'doc-1', state: 'needs_review' })} onDismiss={() => {}} /></ul>);
    expect(screen.getByText('Already in your inbox, waiting for review.')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('names the state of a copy still being worked on', () => {
    render(<ul><DuplicateRow notice={notice} doc={makeDoc({ id: 'doc-1', state: 'analyzing' })} onDismiss={() => {}} /></ul>);
    expect(screen.getByText('Already uploaded (Analysing…).')).toBeInTheDocument();
  });

  it('still says so when the inbox has not loaded that document', () => {
    render(<ul><DuplicateRow notice={notice} doc={undefined} onDismiss={() => {}} /></ul>);
    expect(screen.getByText('Already uploaded.')).toBeInTheDocument();
  });

  it('says a failed earlier copy is being tried again, as the duplicate answer restarts it', () => {
    render(<ul><DuplicateRow notice={notice} doc={makeDoc({ id: 'doc-1', state: 'failed' })} onDismiss={() => {}} /></ul>);
    expect(screen.getByText('Already uploaded; trying it again.')).toBeInTheDocument();
  });
});
