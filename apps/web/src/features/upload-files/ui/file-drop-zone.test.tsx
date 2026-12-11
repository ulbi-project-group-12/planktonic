import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithIntl } from '@/shared/lib/testing';
import { FileDropZone } from './file-drop-zone';

const file = new File(['hello'], 'shot.png', { type: 'image/png' });

function zone(props: { onFiles?: (files: File[]) => void; disabled?: boolean } = {}) {
  renderWithIntl(
    <FileDropZone onFiles={props.onFiles ?? vi.fn()} disabled={props.disabled}>
      <p>feed</p>
    </FileDropZone>,
  );
  return screen.getByTestId('file-drop-zone');
}

const files = (list: File[] = [file]) => ({ dataTransfer: { types: ['Files'], files: list } });
const text = { dataTransfer: { types: ['text/plain'], files: [] } };

describe('FileDropZone (UL-271)', () => {
  it('shows the drop zone while files are dragged over it and hands the dropped files on', () => {
    const onFiles = vi.fn();
    const element = zone({ onFiles });

    fireEvent.dragEnter(element, files());
    expect(screen.getByText('Drop files to attach them')).toBeInTheDocument();

    fireEvent.drop(element, files());
    expect(onFiles).toHaveBeenCalledWith([file]);
    expect(screen.queryByText('Drop files to attach them')).not.toBeInTheDocument();
  });

  it('does not show the zone for dragged text or a link', () => {
    const onFiles = vi.fn();
    const element = zone({ onFiles });

    fireEvent.dragEnter(element, text);
    expect(screen.queryByText('Drop files to attach them')).not.toBeInTheDocument();
    fireEvent.drop(element, text);
    expect(onFiles).not.toHaveBeenCalled();
  });

  it('does not flicker when the pointer moves onto a child', () => {
    const element = zone();
    const child = screen.getByText('feed');

    fireEvent.dragEnter(element, files());
    fireEvent.dragEnter(child, files());
    fireEvent.dragLeave(element, files());
    expect(screen.getByText('Drop files to attach them')).toBeInTheDocument();

    fireEvent.dragLeave(child, files());
    expect(screen.queryByText('Drop files to attach them')).not.toBeInTheDocument();
  });

  it('allows the drop, so the browser does not open the file in the tab', () => {
    const element = zone();
    fireEvent.dragEnter(element, files());
    expect(fireEvent.dragOver(element, files())).toBe(false);
  });

  it('ignores drags where nothing may be attached', () => {
    const onFiles = vi.fn();
    const element = zone({ onFiles, disabled: true });

    fireEvent.dragEnter(element, files());
    expect(screen.queryByText('Drop files to attach them')).not.toBeInTheDocument();
    fireEvent.drop(element, files());
    expect(onFiles).not.toHaveBeenCalled();
  });
});
